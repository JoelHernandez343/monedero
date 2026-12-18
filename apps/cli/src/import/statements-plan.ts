import { ACCOUNT, type ImportPlan, type PlanCard, type PlanCycle, type PlanTransaction } from './plan.ts';
import type { CardDefinition } from './config.ts';
import type { CreditCardStatement, CreditCardStatementFile, StatementTransaction } from './statements-reader.ts';

// Hybrid overlay: replaces workbook debt cycles with real bank statement transactions
// (exact dates, merchants, amounts, cycles, and externalRef) whenever a statement JSON
// exists for a card, while harvesting category and receivable hints from the workbook.

const CYCLE_MATCH_TOLERANCE_DAYS = 5;

export type CycleDiffReason = 'rounding' | 'adjacent_cycle' | 'prepayment_carry' | 'unmatched_charges';

export interface CycleReconciliationDiff {
  card: string;
  closesOn: string;
  statementNetAtoms: bigint;
  workbookNetAtoms: bigint;
  diffAtoms: bigint;
  reason: CycleDiffReason;
}

export interface StatementsOverlayReport {
  cards: string[];
  cyclesReplaced: number;
  cyclesAdded: number;
  cyclesKeptFromWorkbook: number;
  transactionsFromStatements: number;
  matchedReceivables: number;
  matchedCategories: number;
  matchedInstallments: number;
  cycleDiffs: CycleReconciliationDiff[];
}

interface WorkbookHint {
  amountAtoms: bigint;
  kind: 'expense' | 'receivable' | 'msi';
  category?: string;
  fulfills?: PlanTransaction['fulfills'];
}

function daysBetween(a: string, b: string): number {
  const msA = Date.parse(`${a}T00:00:00Z`);
  const msB = Date.parse(`${b}T00:00:00Z`);
  return Math.round(Math.abs(msA - msB) / 86_400_000);
}

/** Fallback category when no workbook term matched: maps Nu's Spanish category if present, else GENERAL. */
function fallbackCategory(tx: StatementTransaction): string {
  if (tx.kind === 'installment_charge') return 'MSI';
  const raw = tx.category?.toLowerCase() ?? '';
  if (raw.includes('transporte')) return 'TRANSPORT';
  if (raw.includes('restaurante') || raw.includes('supermercado')) return 'FOOD';
  if (raw.includes('servicio')) return 'FIXED';
  return 'GENERAL';
}

function txCycleKey(tx: PlanTransaction): string | undefined {
  const cardLine = tx.lines.find((line) => 'card' in line.account && line.cycle);
  if (!cardLine?.cycle) return undefined;
  return `${cardLine.cycle.card}|${cardLine.cycle.closesOn}`;
}

function isWorkbookDebtTx(tx: PlanTransaction): boolean {
  return (tx.type === 'PURCHASE' || tx.type === 'CORRECTION') && txCycleKey(tx) !== undefined;
}

function extractHints(txs: readonly PlanTransaction[], receivableAccountCode: string): WorkbookHint[] {
  return txs.flatMap((tx): WorkbookHint[] => {
    if (tx.type !== 'PURCHASE') return [];
    const cardLine = tx.lines.find((line) => 'card' in line.account);
    if (!cardLine) return [];
    const amountAtoms = -cardLine.amountAtoms;
    if (amountAtoms <= 0n) return [];

    const receivableLine = tx.lines.find((line) => 'code' in line.account && line.account.code === receivableAccountCode);
    if (receivableLine) return [{ amountAtoms, kind: 'receivable' }];

    const expenseLine = tx.lines.find((line) => 'code' in line.account && line.account.code === ACCOUNT.expense.code);
    if (tx.fulfills || expenseLine?.category === 'MSI') {
      return [{ amountAtoms, kind: 'msi', category: 'MSI', ...(tx.fulfills ? { fulfills: tx.fulfills } : {}) }];
    }
    return [{ amountAtoms, kind: 'expense', ...(expenseLine?.category ? { category: expenseLine.category } : {}) }];
  });
}

const absBigInt = (n: bigint) => (n < 0n ? -n : n);

interface RawCycleDiff {
  card: string;
  closesOn: string;
  statementNetAtoms: bigint;
  workbookNetAtoms: bigint;
  diffAtoms: bigint;
  hadPrepayment: boolean;
}

/** Classifies why a cycle's statement net differed from the workbook debt total. */
function classifyCycleDiffs(rawDiffs: readonly RawCycleDiff[], prepaidCycleKeys: ReadonlySet<string>, allCycles: readonly PlanCycle[]): CycleReconciliationDiff[] {
  const prevCycleKey = (card: string, closesOn: string): string | undefined => {
    const cardCycles = allCycles.filter((c) => c.card === card).toSorted((a, b) => a.closesOn.localeCompare(b.closesOn));
    const idx = cardCycles.findIndex((c) => c.closesOn === closesOn);
    return idx > 0 ? `${card}|${cardCycles[idx - 1]!.closesOn}` : undefined;
  };

  const adjacentIndexes = new Set<number>();
  for (let i = 0; i < rawDiffs.length; i++) {
    for (let j = i + 1; j < rawDiffs.length; j++) {
      const a = rawDiffs[i]!;
      const b = rawDiffs[j]!;
      if (a.card !== b.card) continue;
      if (daysBetween(a.closesOn, b.closesOn) <= 45 && absBigInt(a.diffAtoms + b.diffAtoms) <= 500n) {
        adjacentIndexes.add(i);
        adjacentIndexes.add(j);
      }
    }
  }

  return rawDiffs.map((diff, index): CycleReconciliationDiff => {
    const prevKey = prevCycleKey(diff.card, diff.closesOn);
    const reason: CycleDiffReason =
      absBigInt(diff.diffAtoms) <= 500n ? 'rounding'
        : adjacentIndexes.has(index) ? 'adjacent_cycle'
          : diff.hadPrepayment || (prevKey !== undefined && prepaidCycleKeys.has(prevKey)) ? 'prepayment_carry'
            : 'unmatched_charges';

    return {
      card: diff.card,
      closesOn: diff.closesOn,
      statementNetAtoms: diff.statementNetAtoms,
      workbookNetAtoms: diff.workbookNetAtoms,
      diffAtoms: diff.diffAtoms,
      reason,
    };
  });
}

function workbookDebtTotals(txs: readonly PlanTransaction[]): { withPrepaid: bigint; purchasesOnly: bigint; hadPrepayment: boolean } {
  const cardAmount = (tx: PlanTransaction) => {
    const cardLine = tx.lines.find((line) => 'card' in line.account);
    return cardLine ? -cardLine.amountAtoms : 0n;
  };
  const withPrepaid = txs.reduce((sum, tx) => sum + cardAmount(tx), 0n);
  const purchasesOnly = txs.filter((tx) => tx.type === 'PURCHASE').reduce((sum, tx) => sum + cardAmount(tx), 0n);
  const hadPrepayment = txs.some((tx) => tx.type === 'CORRECTION');
  return { withPrepaid, purchasesOnly, hadPrepayment };
}

function takeHint(pool: WorkbookHint[], predicate: (hint: WorkbookHint) => boolean): WorkbookHint | undefined {
  const index = pool.findIndex(predicate);
  if (index === -1) return undefined;
  const [matched] = pool.splice(index, 1);
  return matched;
}

function buildStatementTransactions(
  cardName: string,
  file: CreditCardStatementFile,
  stmt: CreditCardStatement,
  hints: WorkbookHint[],
  receivableAccountCode: string,
): {
  transactions: PlanTransaction[];
  matchedReceivables: number;
  matchedCategories: number;
  matchedInstallments: number;
  statementNetAtoms: bigint;
} {
  const cycle = { card: cardName, closesOn: stmt.periodEnd };
  const cardRef = { card: cardName };
  let matchedReceivables = 0;
  let matchedCategories = 0;
  let matchedInstallments = 0;
  let statementNetAtoms = 0n;

  const transactions = stmt.transactions.flatMap((tx, index): PlanTransaction[] => {
    // Card payments come from the cash side (balance!F) so we never double-post them.
    if (tx.kind === 'payment' || tx.amount.atoms === 0n) return [];

    const key = `statement:${file.bank}:${file.account}:${stmt.periodEnd}#${index + 1}`;
    const externalRef = `stmt:${file.bank}:${file.account}:${stmt.periodEnd}#${index + 1}`;

    if (tx.kind === 'refund' || tx.amount.atoms < 0n) {
      const absAtoms = tx.amount.atoms < 0n ? -tx.amount.atoms : tx.amount.atoms;
      statementNetAtoms -= absAtoms;
      return [{
        key,
        type: 'REFUND',
        effectiveDate: tx.operationDate,
        description: tx.description,
        lines: [
          { account: cardRef, amountAtoms: absAtoms, cycle, externalRef },
          { account: ACCOUNT.expense, amountAtoms: -absAtoms, category: 'GENERAL' },
        ],
      }];
    }

    const amountAtoms = tx.amount.atoms;
    statementNetAtoms += amountAtoms;

    if (tx.kind === 'installment_charge') {
      const msiHint = takeHint(hints, (h) => h.kind === 'msi' && h.amountAtoms === amountAtoms);
      if (msiHint) matchedInstallments++;
      const suffix = tx.installment ? ` (${tx.installment.current}/${tx.installment.total})` : '';
      return [{
        key,
        type: 'PURCHASE',
        effectiveDate: tx.operationDate,
        description: `${tx.description}${suffix}`,
        lines: [
          { account: ACCOUNT.expense, amountAtoms, category: 'MSI' },
          { account: cardRef, amountAtoms: -amountAtoms, cycle, externalRef },
        ],
        ...(msiHint?.fulfills ? { fulfills: msiHint.fulfills } : {}),
      }];
    }

    const receivableHint = takeHint(hints, (h) => h.kind === 'receivable' && h.amountAtoms === amountAtoms);
    if (receivableHint) {
      matchedReceivables++;
      return [{
        key,
        type: 'PURCHASE',
        effectiveDate: tx.operationDate,
        description: tx.description,
        lines: [
          { account: { code: receivableAccountCode }, amountAtoms },
          { account: cardRef, amountAtoms: -amountAtoms, cycle, externalRef },
        ],
      }];
    }

    const expenseHint = takeHint(hints, (h) => h.kind === 'expense' && h.amountAtoms === amountAtoms);
    if (expenseHint) matchedCategories++;
    const category = expenseHint?.category ?? fallbackCategory(tx);

    return [{
      key,
      type: 'PURCHASE',
      effectiveDate: tx.operationDate,
      description: tx.description,
      lines: [
        { account: ACCOUNT.expense, amountAtoms, category },
        { account: cardRef, amountAtoms: -amountAtoms, cycle, externalRef },
      ],
    }];
  });

  return { transactions, matchedReceivables, matchedCategories, matchedInstallments, statementNetAtoms };
}

/**
 * Overlays real credit-card statements onto a workbook ImportPlan.
 * Cycles covered by a statement get exact bank dates, merchants, amounts, and externalRef;
 * cycles without a statement remain from the workbook; newer statements beyond the workbook are added.
 */
export function planStatementsOverlay(
  plan: ImportPlan,
  cardStatements: ReadonlyMap<string, CreditCardStatementFile>,
  cardDefs: readonly CardDefinition[],
  until: string,
  receivableAccountCode: string,
): { plan: ImportPlan; report: StatementsOverlayReport } {
  if (cardStatements.size === 0) {
    return {
      plan,
      report: {
        cards: [],
        cyclesReplaced: 0,
        cyclesAdded: 0,
        cyclesKeptFromWorkbook: plan.cycles.length,
        transactionsFromStatements: 0,
        matchedReceivables: 0,
        matchedCategories: 0,
        matchedInstallments: 0,
        cycleDiffs: [],
      },
    };
  }

  const cardDefByName = new Map(cardDefs.map((c) => [c.name, c]));
  const existingCardNames = new Set(plan.cards.map((c) => c.name));

  // Add cards that exist in statements + workbook.json even if they had no rows in balance.xlsx yet.
  const addedCards: PlanCard[] = [...cardStatements.entries()].flatMap(([cardName, file]): PlanCard[] => {
    if (existingCardNames.has(cardName)) return [];
    const def = cardDefByName.get(cardName);
    const eligible = file.statements.filter((s) => s.periodEnd <= until);
    if (!def || eligible.length === 0) return [];
    const closingDay = Number(eligible.at(-1)!.periodEnd.slice(8));
    return [{
      name: def.name,
      aliases: def.workbookNames,
      limitAtoms: BigInt(def.limitMxn) * 10_000n,
      closingDay,
      paymentWindowDays: def.paymentWindowDays,
    }];
  });

  // Group workbook debt transactions by `card|closesOn` so we can harvest hints and replace cleanly.
  const workbookDebtByCycle = new Map<string, PlanTransaction[]>();
  for (const tx of plan.transactions) {
    if (!isWorkbookDebtTx(tx)) continue;
    const key = txCycleKey(tx);
    if (!key) continue;
    const list = workbookDebtByCycle.get(key) ?? [];
    list.push(tx);
    workbookDebtByCycle.set(key, list);
  }

  const replacedCycleKeys = new Set<string>();
  const prepaidCycleKeys = new Set<string>();
  const cycleDateRemap = new Map<string, string>(); // old `card|closesOn` -> new `periodEnd`
  const replacementCycles = new Map<string, PlanCycle>(); // `card|periodEnd` -> PlanCycle
  const addedTransactions: PlanTransaction[] = [];
  const rawDiffs: RawCycleDiff[] = [];

  let cyclesReplaced = 0;
  let cyclesAdded = 0;
  let matchedReceivables = 0;
  let matchedCategories = 0;
  let matchedInstallments = 0;

  for (const [cardName, file] of cardStatements) {
    const workbookCardCycles = plan.cycles.filter((c) => c.card === cardName);
    const statements = file.statements.filter((s) => s.periodEnd <= until);

    for (const stmt of statements) {
      const matchedCycle = workbookCardCycles.find(
        (c) => !replacedCycleKeys.has(`${c.card}|${c.closesOn}`) && daysBetween(c.closesOn, stmt.periodEnd) <= CYCLE_MATCH_TOLERANCE_DAYS,
      );

      const newCycle: PlanCycle = {
        card: cardName,
        startsOn: stmt.periodStart,
        closesOn: stmt.periodEnd,
        dueOn: stmt.dueDate,
      };
      replacementCycles.set(`${cardName}|${stmt.periodEnd}`, newCycle);

      const hints: WorkbookHint[] = [];
      let workbookTotals: { withPrepaid: bigint; purchasesOnly: bigint; hadPrepayment: boolean } | undefined;

      if (matchedCycle) {
        const oldKey = `${matchedCycle.card}|${matchedCycle.closesOn}`;
        replacedCycleKeys.add(oldKey);
        if (matchedCycle.closesOn !== stmt.periodEnd) {
          cycleDateRemap.set(oldKey, stmt.periodEnd);
        }
        const wbTxs = workbookDebtByCycle.get(oldKey) ?? [];
        hints.push(...extractHints(wbTxs, receivableAccountCode));
        workbookTotals = workbookDebtTotals(wbTxs);
        if (workbookTotals.hadPrepayment) {
          prepaidCycleKeys.add(`${cardName}|${stmt.periodEnd}`);
        }
        cyclesReplaced++;
      } else {
        cyclesAdded++;
      }

      const built = buildStatementTransactions(cardName, file, stmt, hints, receivableAccountCode);
      addedTransactions.push(...built.transactions);
      matchedReceivables += built.matchedReceivables;
      matchedCategories += built.matchedCategories;
      matchedInstallments += built.matchedInstallments;

      if (workbookTotals !== undefined) {
        const diffWithPrepaid = built.statementNetAtoms - workbookTotals.withPrepaid;
        const diffPurchasesOnly = built.statementNetAtoms - workbookTotals.purchasesOnly;
        // debt!M holds both mid-cycle prepayments and refunds: match if either total agrees within 1 cent.
        if (absBigInt(diffWithPrepaid) >= 100n && absBigInt(diffPurchasesOnly) >= 100n) {
          const closerDiff = absBigInt(diffPurchasesOnly) < absBigInt(diffWithPrepaid) ? diffPurchasesOnly : diffWithPrepaid;
          const closerWb = absBigInt(diffPurchasesOnly) < absBigInt(diffWithPrepaid) ? workbookTotals.purchasesOnly : workbookTotals.withPrepaid;
          rawDiffs.push({
            card: cardName,
            closesOn: stmt.periodEnd,
            statementNetAtoms: built.statementNetAtoms,
            workbookNetAtoms: closerWb,
            diffAtoms: closerDiff,
            hadPrepayment: workbookTotals.hadPrepayment,
          });
        }
      }
    }
  }

  // Keep unreplaced workbook cycles + add all statement cycles (deduped by card|closesOn).
  const keptCycles = plan.cycles.filter((c) => !replacedCycleKeys.has(`${c.card}|${c.closesOn}`));
  const cycles = [...keptCycles, ...replacementCycles.values()].toSorted(
    (a, b) => a.card.localeCompare(b.card) || a.closesOn.localeCompare(b.closesOn),
  );

  // Drop replaced workbook debt transactions; remap CARD_PAYMENT cycle references if closesOn shifted.
  const keptTransactions = plan.transactions
    .filter((tx) => !(isWorkbookDebtTx(tx) && replacedCycleKeys.has(txCycleKey(tx) ?? '')))
    .map((tx): PlanTransaction => {
      if (tx.type !== 'CARD_PAYMENT') return tx;
      const updatedLines = tx.lines.map((line) => {
        if (!line.cycle) return line;
        const remapped = cycleDateRemap.get(`${line.cycle.card}|${line.cycle.closesOn}`);
        return remapped ? { ...line, cycle: { ...line.cycle, closesOn: remapped } } : line;
      });
      return { ...tx, lines: updatedLines };
    });

  const cycleDiffs = classifyCycleDiffs(rawDiffs, prepaidCycleKeys, cycles);

  return {
    plan: {
      ...plan,
      cards: [...plan.cards, ...addedCards],
      cycles,
      transactions: [...keptTransactions, ...addedTransactions],
    },
    report: {
      cards: [...cardStatements.keys()].toSorted(),
      cyclesReplaced,
      cyclesAdded,
      cyclesKeptFromWorkbook: keptCycles.length,
      transactionsFromStatements: addedTransactions.length,
      matchedReceivables,
      matchedCategories,
      matchedInstallments,
      cycleDiffs,
    },
  };
}
