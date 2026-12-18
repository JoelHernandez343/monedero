import { addDays, addMonths } from '../dates.ts';
import type { BalanceWorkbook, CellInput, DebtInputColumn, DebtRow } from '../workbook/balance-workbook.ts';
import { FormulaError, numberToAtoms, splitTerms, type Resolve, type Term } from '../workbook/formula.ts';
import { cards as cardDefinitions, cardForWorkbookName, ENVELOPE_COLUMNS, workbookConfig } from './config.ts';

// --- Plan types: what will be created, with symbolic references --------------------

/** A ledger account: a card's liability account, or a seed account by code. */
export type LedgerRef = { card: string } | { code: string };

export interface PlanLine {
  account: LedgerRef;
  amountAtoms: bigint;
  category?: string;
  cycle?: { card: string; closesOn: string };
  externalRef?: string;
}

export interface PlanTransaction {
  key: string;
  type: 'OPENING_BALANCE' | 'PURCHASE' | 'REFUND' | 'INCOME' | 'YIELD' | 'CASH_EXPENSE' | 'ENVELOPE_TRANSFER' | 'CARD_PAYMENT' | 'CORRECTION'
    | 'OBLIGATION_RECOGNITION' | 'SETTLEMENT' | 'REIMBURSEMENT';
  effectiveDate: string;
  description: string;
  lines: PlanLine[];
  fulfills?: { scheduleKey: string; sequenceNo: number };
}

export interface PlanCard { name: string; aliases: string[]; limitAtoms: bigint; closingDay: number; paymentWindowDays: number }
export interface PlanCycle { card: string; startsOn: string; closesOn: string; dueOn: string }

export interface PlanOccurrence {
  sequenceNo: number;
  dueOn: string;
  expectedAtoms: bigint;
  state: 'SCHEDULED' | 'SKIPPED' | 'CANCELLED';
}

export interface PlanSchedule {
  key: string;
  type: 'INSTALLMENT' | 'RECURRING';
  /** The card it charges, or a cash account by ledger code (e.g. for what is owed to someone). */
  card: string;
  cashAccount?: string;
  concept: string;
  status: 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  startsOn: string;
  endsOn?: string;
  installment?: { totalAtoms: bigint; installmentCount: number };
  recurring?: {
    expectedAtoms: bigint; expectedDay?: number; autoPay: boolean; sharedWithParty?: string; shareNumerator?: number; shareDenominator?: number;
    /** Owed to this party each time instead of charged (see recurring_rule.payee_party_id). */
    payeeParty?: string;
  };
  occurrences: PlanOccurrence[];
}

export interface Warning { address: string; message: string }

export interface ImportPlan {
  cards: PlanCard[];
  cycles: PlanCycle[];
  schedules: PlanSchedule[];
  transactions: PlanTransaction[];
  warnings: Warning[];
  skipped: { futureDebtRows: number; futureBalanceRows: number; otherPeoplesFixedCharges: number };
}

// --- Constants ------------------------------------------------------------------

// Prefix of every idempotency key: the workbook format, not the file name, so
// renaming the file never duplicates an import.
export const SOURCE = 'workbook:balance';

const DEBT_COLUMNS: Record<Exclude<DebtInputColumn, 'F' | 'H' | 'M'>, { label: string; category: string }> = {
  C: { label: 'General spending', category: 'GENERAL' },
  D: { label: 'Transport', category: 'TRANSPORT' },
  E: { label: 'Food', category: 'FOOD' },
  G: { label: 'Fixed charge', category: 'FIXED' },
};

export const ACCOUNT = {
  expense: { code: 'expense:general' },
  salary: { code: 'income:salary' },
  otherIncome: { code: 'income:other' },
  opening: { code: 'equity:opening' },
  clearing: { code: 'equity:workbook-clearing' },
} as const;

const PLAN_STATUS: Record<string, PlanSchedule['status']> = {
  ongoing: 'ACTIVE', completed: 'COMPLETED', cancelled: 'CANCELLED', stopped: 'CANCELLED',
};

// --- Helpers ----------------------------------------------------------------------

/**
 * The signed amounts of a cell. A formula is split into its terms; if it cannot
 * be split, or its terms do not add up to the workbook's value, the cell's value
 * is used as a single amount and a warning explains why.
 */
function cellTerms(cell: CellInput, resolve: Resolve, warnings: Warning[]): Term[] {
  const expected = cell.value === null ? null : numberToAtoms(cell.value);
  if (cell.formula) {
    try {
      const terms = splitTerms(cell.formula, cell.address.split('!')[0]!, resolve);
      const sum = terms.reduce((total, term) => total + term.atoms, 0n);
      const difference = expected === null ? 0n : expected - sum;
      // Rounding of referenced values can leave a few atoms; keep the cell's exact total.
      if (difference !== 0n && (difference < 0n ? -difference : difference) <= BigInt(terms.length)) {
        terms.at(-1)!.atoms += difference;
      } else if (difference !== 0n) {
        warnings.push({ address: cell.address, message: `Terms add up to ${sum} atoms, not ${expected}; imported as one amount` });
        return expected ? [{ text: String(cell.value), atoms: expected, refs: [] }] : [];
      }
      return terms.filter((term) => term.atoms !== 0n);
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
      warnings.push({ address: cell.address, message: `Formula not split (${error.message}); imported as one amount` });
    }
  }
  return expected ? [{ text: String(cell.value), atoms: expected, refs: [] }] : [];
}

/** "debt!N12" → 12 when the reference points at `sheet!column<row>`. */
function referencedRow(ref: string, sheet: string, column: string): number | undefined {
  const match = new RegExp(`^${sheet}!${column}(\\d+)$`).exec(ref);
  return match ? Number(match[1]) : undefined;
}

const mostCommon = (values: number[]) =>
  [...Map.groupBy(values, (v) => v)].sort((a, b) => b[1].length - a[1].length)[0]![0];

const termLabel = (address: string, index: number, count: number, term: Term) =>
  `${address}${count > 1 ? ` #${index + 1}/${count}` : ''}${term.refs.length > 0 ? ` (${term.text})` : ''}`;

// --- Planner ------------------------------------------------------------------------

/** Builds the import plan for balance.xlsx; records dated after `until` are planning, not facts. */
export function planBalanceImport(workbook: BalanceWorkbook, until: string): ImportPlan {
  const { accounts, sharedWith } = workbookConfig();
  const available = { code: accounts.available };
  const warnings: Warning[] = [];
  const transactions: PlanTransaction[] = [];
  const skipped = { futureDebtRows: 0, futureBalanceRows: 0, otherPeoplesFixedCharges: 0 };

  // Cards and cycles from the debt rows up to `until`.
  const debtRows: (DebtRow & { card: string })[] = [];
  for (const row of workbook.debt) {
    if (row.period > until) { skipped.futureDebtRows++; continue; }
    const card = cardForWorkbookName(row.account);
    if (!card) { warnings.push({ address: `debt!B${row.row}`, message: `Unknown card "${row.account}"; row skipped` }); continue; }
    debtRows.push({ ...row, card: card.name });
  }
  const debtRowByNumber = new Map(debtRows.map((row) => [row.row, row]));

  const cards: PlanCard[] = cardDefinitions()
    .filter((card) => debtRows.some((row) => row.card === card.name))
    .map((card) => ({
      name: card.name,
      aliases: card.workbookNames,
      limitAtoms: BigInt(card.limitMxn) * 10_000n,
      closingDay: mostCommon(debtRows.filter((row) => row.card === card.name).map((row) => Number(row.period.slice(8)))),
      paymentWindowDays: card.paymentWindowDays,
    }));

  // A debt row's date is when its cycle starts: the closing date of the previous
  // statement. The cycle closes on the card's next row date, or a month later on
  // its closing day for the last row.
  const closesOnByRow = new Map<string, string>();
  const cycles: PlanCycle[] = cards.flatMap((card) => {
    const periods = [...new Set(debtRows.filter((row) => row.card === card.name).map((row) => row.period))].toSorted();
    return periods.map((period, index) => {
      const closesOn = periods[index + 1] ?? addMonths(period, 1, card.closingDay);
      closesOnByRow.set(`${card.name}|${period}`, closesOn);
      return { card: card.name, startsOn: addDays(period, 1), closesOn, dueOn: addDays(closesOn, card.paymentWindowDays) };
    });
  });
  const cycleOf = (row: { card: string; period: string }) => {
    const closesOn = closesOnByRow.get(`${row.card}|${row.period}`);
    if (closesOn === undefined) throw new Error(`No cycle for ${row.card} starting after ${row.period}`);
    return { card: row.card, startsOn: addDays(row.period, 1), closesOn };
  };
  // The workbook only has a cycle's totals: its charges are dated on its closing
  // date, or on the cutoff while the cycle is still open.
  const chargeDate = (cycle: { startsOn: string; closesOn: string }) => {
    if (cycle.closesOn <= until) return cycle.closesOn;
    return cycle.startsOn > until ? cycle.startsOn : until;
  };

  // MSI plans: which installments the debt sheet references, in period order.
  const deferredByRow = new Map(workbook.deferred.map((plan) => [plan.row, plan]));
  const installmentsLinked = new Map<number, number>(); // deferred row → installments linked so far
  const scheduleKey = (deferredRow: number) => `${SOURCE}:deferred!A${deferredRow}`;
  const plannedCards = new Set(cards.map((card) => card.name));

  // Debt sheet: one transaction per amount of each input cell.
  for (const row of [...debtRows].sort((a, b) => a.period.localeCompare(b.period) || a.row - b.row)) {
    const { startsOn, closesOn } = cycleOf(row);
    const cycle = { card: row.card, closesOn };
    const card = { card: row.card };
    const chargedOn = chargeDate({ startsOn, closesOn });
    const where = `${row.card} · closes ${closesOn}`;

    for (const [column, { label, category }] of Object.entries(DEBT_COLUMNS) as [keyof typeof DEBT_COLUMNS, { label: string; category: string }][]) {
      const cell = row.cells[column];
      const terms = cellTerms(cell, workbook.resolve, warnings);
      terms.forEach((term, i) => transactions.push({
        key: `${SOURCE}:${cell.address}#${i + 1}`,
        type: 'PURCHASE',
        effectiveDate: chargedOn,
        description: `${label}, imported · ${where} · ${termLabel(cell.address, i, terms.length, term)}`,
        lines: [
          { account: ACCOUNT.expense, amountAtoms: term.atoms, category },
          { account: card, amountAtoms: -term.atoms, cycle },
        ],
      }));
    }

    const external = row.cells.H;
    const externalTerms = cellTerms(external, workbook.resolve, warnings);
    externalTerms.forEach((term, i) => transactions.push({
      key: `${SOURCE}:${external.address}#${i + 1}`,
      type: 'PURCHASE',
      effectiveDate: chargedOn,
      description: `Purchase owed to you, imported · ${where} · ${termLabel(external.address, i, externalTerms.length, term)}`,
      lines: [
        { account: { code: accounts.receivable }, amountAtoms: term.atoms },
        { account: card, amountAtoms: -term.atoms, cycle },
      ],
    }));

    const deferred = row.cells.F;
    const deferredTerms = cellTerms(deferred, workbook.resolve, warnings);
    deferredTerms.forEach((term, i) => {
      const planRow = term.refs.length === 1 ? referencedRow(term.refs[0]!, 'deferred', 'H') : undefined;
      const plan = planRow === undefined ? undefined : deferredByRow.get(planRow);
      let fulfills: PlanTransaction['fulfills'];
      if (plan && cardForWorkbookName(plan.account)?.name && plannedCards.has(cardForWorkbookName(plan.account)!.name)) {
        const sequenceNo = (installmentsLinked.get(plan.row) ?? 0) + 1;
        if (sequenceNo <= plan.periods) {
          installmentsLinked.set(plan.row, sequenceNo);
          fulfills = { scheduleKey: scheduleKey(plan.row), sequenceNo };
        } else {
          warnings.push({ address: deferred.address, message: `${plan.concept} has only ${plan.periods} installments; extra one imported unlinked` });
        }
      }
      transactions.push({
        key: `${SOURCE}:${deferred.address}#${i + 1}`,
        type: 'PURCHASE',
        effectiveDate: chargedOn,
        description: plan
          ? `MSI ${plan.concept}${fulfills ? ` (${fulfills.sequenceNo}/${plan.periods})` : ''} · ${where}`
          : `MSI, imported · ${where} · ${termLabel(deferred.address, i, deferredTerms.length, term)}`,
        lines: [
          { account: ACCOUNT.expense, amountAtoms: term.atoms, category: 'MSI' },
          { account: card, amountAtoms: -term.atoms, cycle },
        ],
        ...(fulfills ? { fulfills } : {}),
      });
    });

    const prepaid = row.cells.M;
    const prepaidTerms = cellTerms(prepaid, workbook.resolve, warnings);
    prepaidTerms.forEach((term, i) => transactions.push({
      key: `${SOURCE}:${prepaid.address}#${i + 1}`,
      type: 'CORRECTION',
      effectiveDate: chargedOn,
      description: `Prepayment or correction, imported · ${where} · ${termLabel(prepaid.address, i, prepaidTerms.length, term)}`,
      // prepaid is subtracted from the subtotal: a positive amount reduces the card debt.
      lines: [
        { account: card, amountAtoms: term.atoms, cycle },
        { account: ACCOUNT.clearing, amountAtoms: -term.atoms },
      ],
    }));
  }

  // MSI and fixed-charge schedules.
  const schedules: PlanSchedule[] = [];
  for (const plan of workbook.deferred) {
    const card = cardForWorkbookName(plan.account);
    if (!card || !plannedCards.has(card.name)) {
      warnings.push({ address: `deferred!E${plan.row}`, message: `MSI "${plan.concept}" is on card "${plan.account}", which is not imported; skipped` });
      continue;
    }
    const status = PLAN_STATUS[plan.status.toLowerCase()] ?? 'ACTIVE';
    const totalAtoms = numberToAtoms(plan.amount);
    let perPeriod = numberToAtoms(plan.perPeriod);
    if (perPeriod * BigInt(plan.periods - 1) >= totalAtoms) perPeriod = totalAtoms / BigInt(plan.periods);
    const linked = installmentsLinked.get(plan.row) ?? 0;
    schedules.push({
      key: scheduleKey(plan.row),
      type: 'INSTALLMENT',
      card: card.name,
      concept: plan.concept,
      status,
      startsOn: plan.start,
      endsOn: addMonths(plan.start, plan.periods - 1),
      installment: { totalAtoms, installmentCount: plan.periods },
      occurrences: Array.from({ length: plan.periods }, (_, i) => {
        const dueOn = addMonths(plan.start, i);
        const sequenceNo = i + 1;
        // Linked installments are fulfilled by their transactions; the rest are
        // pending only while the plan is ongoing and the due date is still ahead.
        const state: PlanOccurrence['state'] =
          sequenceNo <= linked || (status === 'ACTIVE' && dueOn > until) ? 'SCHEDULED'
            : status === 'CANCELLED' ? 'CANCELLED' : 'SKIPPED';
        const expectedAtoms = sequenceNo < plan.periods ? perPeriod : totalAtoms - perPeriod * BigInt(plan.periods - 1);
        return { sequenceNo, dueOn, expectedAtoms, state };
      }),
    });
  }

  // Fixed charges up to the cutoff are in the workbook already (debt column G):
  // their schedules start the day after, so charging what is due never repeats them.
  const afterCutoff = addDays(until, 1);
  for (const charge of workbook.fixed) {
    const card = cardForWorkbookName(charge.card);
    if (!card || !plannedCards.has(card.name)) { skipped.otherPeoplesFixedCharges++; continue; }
    const half = charge.shared !== null && Math.abs(charge.shared * 2 - charge.amount) < 0.005;
    schedules.push({
      key: `${SOURCE}:fixed!A${charge.row}`,
      type: 'RECURRING',
      card: card.name,
      concept: charge.concept,
      status: PLAN_STATUS[charge.status.toLowerCase()] ?? 'ACTIVE',
      startsOn: afterCutoff,
      recurring: {
        expectedAtoms: numberToAtoms(charge.amount),
        ...(charge.day ? { expectedDay: charge.day } : {}),
        autoPay: charge.autoPay,
        ...(half && sharedWith ? { sharedWithParty: sharedWith, shareNumerator: 1, shareDenominator: 2 } : {}),
      },
      occurrences: [],
    });
  }

  // Balance sheet: fortnight by fortnight, carrying the previous envelopes forward.
  let previous: { envelopes: bigint[]; left: bigint } | undefined;
  for (const row of workbook.balance) {
    if (row.date > until) { skipped.futureBalanceRows++; continue; }
    const { B, E, F, G } = row.cells;
    const atomsOf = (cell: CellInput) => (cell.value === null ? 0n : numberToAtoms(cell.value));
    const at = row.date;
    const tx = (key: string, type: PlanTransaction['type'], description: string, lines: PlanLine[]) =>
      transactions.push({ key: `${SOURCE}:${key}`, type, effectiveDate: at, description: `${description} · fortnight ${at}`, lines });
    const cash = (key: string, atoms: bigint, description: string, inflow: LedgerRef) => {
      if (atoms > 0n) tx(key, 'INCOME', description, [{ account: available, amountAtoms: atoms }, { account: inflow, amountAtoms: -atoms }]);
      else if (atoms < 0n) tx(key, 'CASH_EXPENSE', description, [{ account: ACCOUNT.expense, amountAtoms: -atoms, category: 'ADJUSTMENT' }, { account: available, amountAtoms: atoms }]);
    };

    // B: debit = previous envelopes + left, plus this fortnight's income.
    if (!previous) {
      const opening = atomsOf(B);
      tx(`${B.address}`, 'OPENING_BALANCE', 'Opening balance, imported', [
        { account: available, amountAtoms: opening }, { account: ACCOUNT.opening, amountAtoms: -opening },
      ]);
    } else {
      const expectedCarry = previous.envelopes.reduce((sum, atoms) => sum + atoms, previous.left);
      const terms = cellTerms(B, workbook.resolve, warnings);
      const carryTerms = terms.filter((term) => term.refs.length > 0);
      if (B.formula && carryTerms.length > 0) {
        terms.filter((term) => term.refs.length === 0).forEach((term, i) =>
          cash(`${B.address}#${i + 1}`, term.atoms, `Income, imported (${B.address}: ${term.text})`, ACCOUNT.salary));
        const carry = carryTerms.reduce((sum, term) => sum + term.atoms, 0n);
        if (carry !== expectedCarry) {
          warnings.push({ address: B.address, message: `Carries ${carry} atoms forward, not the previous saving & left ${expectedCarry}; difference posted as a correction` });
          const difference = carry - expectedCarry;
          tx(`${B.address}#carry`, 'CORRECTION', `Carry-forward difference in ${B.address}`, [
            { account: available, amountAtoms: difference }, { account: ACCOUNT.clearing, amountAtoms: -difference },
          ]);
        }
      } else {
        // A typed value (or a formula without references): income is the difference.
        cash(`${B.address}#derived`, atomsOf(B) - expectedCarry, `Derived income (${B.address} minus the carry-forward)`, ACCOUNT.salary);
      }
    }

    // Envelope columns (C, D): what was set aside or taken out since the previous fortnight.
    const envelopes = ENVELOPE_COLUMNS.map((column) => atomsOf(row.cells[column]));
    ENVELOPE_COLUMNS.forEach((column, i) => {
      const change = envelopes[i]! - (previous?.envelopes[i] ?? 0n);
      if (change === 0n) return;
      const cell = row.cells[column];
      const code = accounts.envelopes[column];
      if (!code) {
        warnings.push({ address: cell.address, message: `Column ${column} has no envelope in the workbook configuration; change not imported` });
        return;
      }
      tx(cell.address, 'ENVELOPE_TRANSFER', `${change > 0n ? 'Set aside in' : 'Take out of'} ${code}`, [
        { account: { code }, amountAtoms: change }, { account: available, amountAtoms: -change },
      ]);
    });

    // E: adjustments, one transaction per amount.
    const adjustments = cellTerms(E, workbook.resolve, warnings);
    adjustments.forEach((term, i) =>
      cash(`${E.address}#${i + 1}`, term.atoms, `Adjustment, imported (${termLabel(E.address, i, adjustments.length, term)})`, ACCOUNT.otherIncome));

    // F: card payments, linked to the debt row each term references.
    const payments = cellTerms(F, workbook.resolve, warnings);
    payments.forEach((term, i) => {
      const debtRow = term.refs.length === 1 ? debtRowByNumber.get(referencedRow(term.refs[0]!, 'debt', 'N') ?? -1) : undefined;
      if (!debtRow) {
        warnings.push({ address: F.address, message: `Payment "${term.text}" is not linked to an imported card cycle; posted against the clearing account` });
      }
      const paid = -term.atoms; // payments are negative in the workbook
      const paidCycle = debtRow ? cycleOf(debtRow) : undefined;
      tx(`${F.address}#${i + 1}`, 'CARD_PAYMENT', paidCycle ? `Payment to ${paidCycle.card} · closes ${paidCycle.closesOn}` : `Unlinked card payment (${F.address})`, [
        paidCycle
          ? { account: { card: paidCycle.card }, amountAtoms: paid, cycle: { card: paidCycle.card, closesOn: paidCycle.closesOn } }
          : { account: ACCOUNT.clearing, amountAtoms: paid },
        { account: available, amountAtoms: -paid },
      ]);
    });

    previous = { envelopes, left: atomsOf(G) };
  }

  return { cards, cycles, schedules, transactions, warnings, skipped };
}
