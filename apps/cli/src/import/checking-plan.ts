import { ACCOUNT, SOURCE, type ImportPlan, type PlanCycle, type PlanTransaction } from './plan.ts';
import type { CardDefinition } from './config.ts';
import type { CheckingStatementFile } from './statements-reader.ts';

// Overlays a checking statement JSON (e.g. Cuenta Nu) onto the balance sheet's cash side.
// Replaces synthetic workbook cash rows within the covered period with real deposits,
// withdrawals, monthly yields, and Cajita/bucket envelope transfers while preserving
// card-payment cycle links from balance!F.

const PAYMENT_MATCH_DAYS = 20;
const SALARY_MIN_ATOMS = 100_000_000n; // 10,000 MXN heuristic for salary transfers

export interface CheckingOverlayReport {
  bank: string;
  account: string;
  months: number;
  periodStart: string;
  periodEnd: string;
  workbookCashReplaced: number;
  workbookCashKept: number;
  deposits: number;
  withdrawals: number;
  cardPaymentsMatched: number;
  envelopeTransfers: number;
  yields: number;
  totalYieldAtoms: bigint;
}

interface CardPaymentHint {
  date: string;
  amountAtoms: bigint;
  card: string;
  closesOn: string;
}

function daysBetween(a: string, b: string): number {
  return Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
}

function isWorkbookBalanceCashTx(tx: PlanTransaction): boolean {
  return tx.key.startsWith(`${SOURCE}:balance!`);
}

function resolveBucketEnvelope(bucket: string | undefined, bucketEnvelopes: Readonly<Record<string, string>>): string | undefined {
  if (!bucket) return undefined;
  const lower = bucket.trim().toLowerCase();
  const match = Object.entries(bucketEnvelopes)
    .toSorted(([a], [b]) => b.length - a.length)
    .find(([prefix]) => lower.startsWith(prefix.toLowerCase()));
  return match?.[1];
}

function looksLikeSalaryDeposit(description: string, amountAtoms: bigint): boolean {
  if (amountAtoms < SALARY_MIN_ATOMS) return false;
  return /BANAMEX|NOMINA|N[ÓO]MINA|PAYROLL|CUENTAS PERSONALES/i.test(description);
}

function takeMatchingPaymentHint(
  hints: CardPaymentHint[],
  date: string,
  amountAtoms: bigint,
): CardPaymentHint | undefined {
  let bestIndex = -1;
  let bestDays = Infinity;
  for (let i = 0; i < hints.length; i++) {
    const hint = hints[i];
    if (!hint || hint.amountAtoms !== amountAtoms) continue;
    const days = daysBetween(hint.date, date);
    if (days <= PAYMENT_MATCH_DAYS && days < bestDays) {
      bestDays = days;
      bestIndex = i;
    }
  }
  if (bestIndex === -1) return undefined;
  const [matched] = hints.splice(bestIndex, 1);
  return matched;
}

function matchCardByDescription(description: string, cardDefs: readonly CardDefinition[]): string | undefined {
  const lower = description.toLowerCase();
  const found = cardDefs.find((card) =>
    (card.paymentMatchers ?? []).some((matcher) => lower.includes(matcher.toLowerCase())),
  );
  return found?.name;
}

function buildCyclePendingMap(transactions: readonly PlanTransaction[]): Map<string, bigint> {
  const pending = new Map<string, bigint>();
  for (const tx of transactions) {
    for (const line of tx.lines) {
      if (!('card' in line.account) || !line.cycle) continue;
      const key = `${line.cycle.card}|${line.cycle.closesOn}`;
      pending.set(key, (pending.get(key) ?? 0n) - line.amountAtoms);
    }
  }
  return pending;
}

/**
 * Picks the cycle a card payment applies to:
 * 1. Latest closed cycle (`closesOn <= date`) that still has a positive balance due;
 * 2. Else an open cycle containing `date` (mid-cycle prepayment);
 * 3. Else the latest closed cycle, or the card's first cycle.
 */
function pickCycleForPayment(
  cardName: string,
  date: string,
  cycles: readonly PlanCycle[],
  cyclePending: ReadonlyMap<string, bigint>,
): PlanCycle | undefined {
  const cardCycles = cycles.filter((c) => c.card === cardName).toSorted((a, b) => a.closesOn.localeCompare(b.closesOn));
  if (cardCycles.length === 0) return undefined;

  const closedUnpaid = cardCycles.findLast((c) => c.closesOn <= date && (cyclePending.get(`${cardName}|${c.closesOn}`) ?? 0n) > 0n);
  if (closedUnpaid) return closedUnpaid;

  const openContaining = cardCycles.find((c) => c.startsOn <= date && date <= c.closesOn);
  if (openContaining) return openContaining;

  return cardCycles.findLast((c) => c.closesOn <= date) ?? cardCycles[0];
}

/**
 * Overlays a checking account's statement JSON onto `plan`.
 * Replaces workbook `balance!` cash transactions inside `[firstStart, lastEnd]` with
 * real checking transactions, monthly yields, and configured bucket envelope transfers.
 */
export function planCheckingOverlay(
  plan: ImportPlan,
  file: CheckingStatementFile,
  until: string,
  availableAccountCode: string,
  bucketEnvelopes: Readonly<Record<string, string>> = {},
  cardDefs: readonly CardDefinition[] = [],
): { plan: ImportPlan; report: CheckingOverlayReport | undefined } {
  const statements = file.statements
    .filter((s) => s.periodEnd <= until)
    .toSorted((a, b) => a.periodEnd.localeCompare(b.periodEnd));
  const first = statements[0];
  const last = statements.at(-1);
  if (!first || !last) {
    return { plan, report: undefined };
  }

  const periodStart = first.periodStart;
  const periodEnd = last.periodEnd;
  const available = { code: availableAccountCode };
  const inCoveredRange = (date: string) => date >= periodStart && date <= periodEnd;

  // Harvest card-payment cycle links from balance!F inside the covered range before replacing them.
  const paymentHints: CardPaymentHint[] = plan.transactions.flatMap((tx): CardPaymentHint[] => {
    if (!isWorkbookBalanceCashTx(tx) || tx.type !== 'CARD_PAYMENT' || !inCoveredRange(tx.effectiveDate)) return [];
    const cardLine = tx.lines.find((line) => 'card' in line.account && line.cycle);
    if (!cardLine || !('card' in cardLine.account) || !cardLine.cycle || cardLine.amountAtoms <= 0n) return [];
    return [{
      date: tx.effectiveDate,
      amountAtoms: cardLine.amountAtoms,
      card: cardLine.account.card,
      closesOn: cardLine.cycle.closesOn,
    }];
  });

  const keptTransactions = plan.transactions.filter(
    (tx) => !(isWorkbookBalanceCashTx(tx) && inCoveredRange(tx.effectiveDate)),
  );
  const workbookCashReplaced = plan.transactions.length - keptTransactions.length;
  const workbookCashKept = keptTransactions.filter(isWorkbookBalanceCashTx).length;
  const cyclePending = buildCyclePendingMap(keptTransactions);

  let deposits = 0;
  let withdrawals = 0;
  let cardPaymentsMatched = 0;
  let envelopeTransfers = 0;
  let yields = 0;
  let totalYieldAtoms = 0n;

  const openingTx: PlanTransaction[] = first.summary.openingBalance.atoms > 0n
    ? [{
        key: `statement:${file.bank}:${file.account}:${first.periodStart}#opening`,
        type: 'OPENING_BALANCE',
        effectiveDate: first.periodStart,
        description: `Opening balance (${file.bank}/${file.account})`,
        lines: [
          { account: available, amountAtoms: first.summary.openingBalance.atoms },
          { account: ACCOUNT.opening, amountAtoms: -first.summary.openingBalance.atoms },
        ],
      }]
    : [];

  const checkingTransactions: PlanTransaction[] = statements.flatMap((stmt): PlanTransaction[] => {
    const stmtTxs = stmt.transactions.flatMap((tx, index): PlanTransaction[] => {
      if (tx.kind === 'info' || tx.amount.atoms === 0n) return [];

      const key = `statement:${file.bank}:${file.account}:${stmt.periodEnd}#${index + 1}`;
      const externalRef = `stmt:${file.bank}:${file.account}:${stmt.periodEnd}#${index + 1}`;

      if (tx.kind === 'internal_transfer') {
        const envelopeCode = resolveBucketEnvelope(tx.bucket, bucketEnvelopes);
        if (!envelopeCode) return [];
        // In Cuenta Nu, "Depósito en Cajita" is negative on Cuenta -> positive into the reserved envelope.
        const envelopeDelta = -tx.amount.atoms;
        envelopeTransfers++;
        return [{
          key,
          type: 'ENVELOPE_TRANSFER',
          effectiveDate: tx.date,
          description: tx.description,
          lines: [
            { account: { code: envelopeCode }, amountAtoms: envelopeDelta },
            { account: available, amountAtoms: -envelopeDelta, externalRef },
          ],
        }];
      }

      if (tx.kind === 'deposit' || tx.amount.atoms > 0n) {
        const amountAtoms = tx.amount.atoms > 0n ? tx.amount.atoms : -tx.amount.atoms;
        const inflow = looksLikeSalaryDeposit(tx.description, amountAtoms) ? ACCOUNT.salary : ACCOUNT.otherIncome;
        deposits++;
        return [{
          key,
          type: 'INCOME',
          effectiveDate: tx.date,
          description: tx.description,
          lines: [
            { account: available, amountAtoms, externalRef },
            { account: inflow, amountAtoms: -amountAtoms },
          ],
        }];
      }

      const absAtoms = tx.amount.atoms < 0n ? -tx.amount.atoms : tx.amount.atoms;
      const matchedCardName = matchCardByDescription(tx.description, cardDefs);
      if (matchedCardName) {
        const cycle = pickCycleForPayment(matchedCardName, tx.date, plan.cycles, cyclePending);
        if (cycle) {
          const cycleKey = `${matchedCardName}|${cycle.closesOn}`;
          cyclePending.set(cycleKey, (cyclePending.get(cycleKey) ?? 0n) - absAtoms);
          cardPaymentsMatched++;
          return [{
            key,
            type: 'CARD_PAYMENT',
            effectiveDate: tx.date,
            description: tx.description,
            lines: [
              {
                account: { card: matchedCardName },
                amountAtoms: absAtoms,
                cycle: { card: matchedCardName, closesOn: cycle.closesOn },
              },
              { account: available, amountAtoms: -absAtoms, externalRef },
            ],
          }];
        }
      }

      const paymentHint = takeMatchingPaymentHint(paymentHints, tx.date, absAtoms);
      if (paymentHint) {
        const cycleKey = `${paymentHint.card}|${paymentHint.closesOn}`;
        cyclePending.set(cycleKey, (cyclePending.get(cycleKey) ?? 0n) - absAtoms);
        cardPaymentsMatched++;
        return [{
          key,
          type: 'CARD_PAYMENT',
          effectiveDate: tx.date,
          description: tx.description,
          lines: [
            {
              account: { card: paymentHint.card },
              amountAtoms: absAtoms,
              cycle: { card: paymentHint.card, closesOn: paymentHint.closesOn },
            },
            { account: available, amountAtoms: -absAtoms, externalRef },
          ],
        }];
      }

      withdrawals++;
      return [{
        key,
        type: 'CASH_EXPENSE',
        effectiveDate: tx.date,
        description: tx.description,
        lines: [
          { account: ACCOUNT.expense, amountAtoms: absAtoms, category: 'GENERAL' },
          { account: available, amountAtoms: -absAtoms, externalRef },
        ],
      }];
    });

    const yieldAtoms = stmt.summary.interestEarned?.atoms ?? 0n;
    const yieldTx: PlanTransaction[] = yieldAtoms > 0n
      ? (() => {
          yields++;
          totalYieldAtoms += yieldAtoms;
          return [{
            key: `statement:${file.bank}:${file.account}:${stmt.periodEnd}#yield`,
            type: 'YIELD',
            effectiveDate: stmt.periodEnd,
            description: `Monthly yield (${file.bank}/${file.account} · ${stmt.periodEnd.slice(0, 7)})`,
            lines: [
              {
                account: available,
                amountAtoms: yieldAtoms,
                externalRef: `stmt:${file.bank}:${file.account}:${stmt.periodEnd}#yield`,
              },
              { account: ACCOUNT.otherIncome, amountAtoms: -yieldAtoms },
            ],
          }];
        })()
      : [];

    const feesAtoms = stmt.summary.fees?.atoms ?? 0n;
    const feeTx: PlanTransaction[] = feesAtoms > 0n
      ? [{
          key: `statement:${file.bank}:${file.account}:${stmt.periodEnd}#fees`,
          type: 'CASH_EXPENSE',
          effectiveDate: stmt.periodEnd,
          description: `Account fees (${file.bank}/${file.account} · ${stmt.periodEnd.slice(0, 7)})`,
          lines: [
            { account: ACCOUNT.expense, amountAtoms: feesAtoms, category: 'GENERAL' },
            {
              account: available,
              amountAtoms: -feesAtoms,
              externalRef: `stmt:${file.bank}:${file.account}:${stmt.periodEnd}#fees`,
            },
          ],
        }]
      : [];

    return [...stmtTxs, ...yieldTx, ...feeTx];
  });

  return {
    plan: {
      ...plan,
      transactions: [...keptTransactions, ...openingTx, ...checkingTransactions],
    },
    report: {
      bank: file.bank,
      account: file.account,
      months: statements.length,
      periodStart,
      periodEnd,
      workbookCashReplaced,
      workbookCashKept,
      deposits,
      withdrawals,
      cardPaymentsMatched,
      envelopeTransfers,
      yields,
      totalYieldAtoms,
    },
  };
}
