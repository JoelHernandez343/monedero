import { addDays } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import type { ParentsItem, ParentsSheet, ParentsWorkbook } from '../workbook/parents-workbook.ts';
import { numberToAtoms } from '../workbook/formula.ts';
import type { ParentsConfig } from './config.ts';
import { ACCOUNT, type ImportPlan, type PlanLine, type PlanSchedule, type PlanTransaction, type Warning } from './plan.ts';

// The parents-balance workbook on top of the balance plan. Each fortnight sheet
// becomes what it records with them, on their account (accounts.receivable):
//   - what they owe you: a purchase the debt sheet's column H already put on
//     their account is recognized (and named after the sheet); the rest is
//     recorded, against ADJUSTMENT so it stays out of your spending;
//   - what you owe them: an obligation (OBLIGATION_RECOGNITION, a FIXED expense);
//   - the payment: the balance!E adjustment that paid the sheet's net becomes a
//     SETTLEMENT (or, when they paid you, a REIMBURSEMENT).
// A row that only carries the previous sheet's difference ("Ajuste Quincena
// pasada", or a formula on another sheet) is not recorded: the balance carries it.

export interface ParentsReport {
  sheets: number;
  recognized: number;
  recorded: { theyOwe: number; youOwe: number };
  settlements: number;
  carriesSkipped: number;
  /** Purchases on their account that no sheet lists. */
  unlisted: { address: string; date: string; atoms: bigint }[];
  /** The correction that brings the history to zero on config.evenOn, in atoms. */
  correctionAtoms: bigint | null;
  /** Their balance on the cutoff the plan leaves: what came after you were even. */
  expectedAtoms: bigint;
}

const KEY = 'workbook:parents';
/** How far a purchase and the sheet that lists it may be apart. */
const LISTED_WITHIN_DAYS = 45;
/** How far before a sheet and after its period its payment may be. */
const PAID_BEFORE_DAYS = 15;
const PAID_AFTER_DAYS = 35;
/** Amounts in the workbook are rounded to cents, so atoms may differ by less. */
const SAME_AMOUNT_ATOMS = 200n;

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
const sameAmount = (a: bigint, b: bigint) => (a > b ? a - b : b - a) < SAME_AMOUNT_ATOMS;

/** A row that only carries the previous sheet's difference forward. */
export const isCarry = (item: ParentsItem) =>
  (item.cell.formula?.includes('!') ?? false) || /^ajuste (quincena pasada|de \$)/i.test(item.concept.trim());

const atomsOf = (item: ParentsItem) => numberToAtoms(item.cell.value ?? 0);

/** A concept without its share marks, so "Walmart (1/2)" and "Walmart (2/2)" are the same purchase. */
const baseConcept = (concept: string) => concept.replace(/\(\s*\d+\s*\/\s*\d+\s*\)?/g, '').trim().toLowerCase();
const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);
const sideTotal = (sheet: ParentsSheet, side: ParentsItem['side'], keep: (item: ParentsItem) => boolean = () => true) =>
  sum(sheet.items.filter((item) => item.side === side && keep(item)).map(atomsOf));

/** What you owe minus what they owe in a sheet: what you pay them (negative: they pay you). */
export const sheetNet = (sheet: ParentsSheet) => sideTotal(sheet, 'YOU') - sideTotal(sheet, 'THEY');

/**
 * What was actually paid for a sheet: its net, unless the next sheet carries a
 * difference (they owe you what you paid over it; you owe them what you paid under).
 */
export const sheetPayment = (sheet: ParentsSheet, next: ParentsSheet | undefined) =>
  sheetNet(sheet) + (next ? sideTotal(next, 'THEY', isCarry) - sideTotal(next, 'YOU', isCarry) : 0n);

interface Period { sheet: ParentsSheet; next: ParentsSheet | undefined; endsOn: string }

/** Each sheet runs to the day before the next one, or to the last date its name gives. */
function periods(sheets: ParentsSheet[]): Period[] {
  return sheets.map((sheet, i) => {
    const next = sheets[i + 1];
    const beforeNext = next ? addDays(next.startsOn, -1) : sheet.startsOn;
    const named = sheet.endsOn ?? sheet.startsOn;
    return { sheet, next, endsOn: named > beforeNext ? named : beforeNext };
  });
}

/** The amount on `code` in a transaction, if it posts there. */
const amountOn = (tx: PlanTransaction, code: string) => tx.lines.find((line) => 'code' in line.account && line.account.code === code)?.amountAtoms;

export function planParentsImport(workbook: ParentsWorkbook, plan: ImportPlan, until: string, config: ParentsConfig, receivable: string, available: string): {
  plan: ImportPlan; report: ParentsReport;
} {
  const party = { code: receivable };
  const warnings: Warning[] = workbook.ignored.map((name) => ({ address: `parents!${name}`, message: 'Not a fortnight sheet; skipped' }));
  const imported = periods(workbook.sheets).filter((p) => p.sheet.startsOn <= until);

  // What the debt sheet (or statement overlay) put on their account, and the cash movements that may be payments.
  const purchases = plan.transactions.filter(
    (tx) => (tx.key.includes(':debt!H') || tx.key.startsWith('statement:')) && tx.type === 'PURCHASE' && amountOn(tx, receivable) !== undefined,
  );
  const adjustments = plan.transactions.filter(
    (tx) => (tx.key.includes(':balance!E') || tx.key.startsWith('statement:')) && (tx.type === 'CASH_EXPENSE' || tx.type === 'INCOME') && amountOn(tx, available) !== undefined,
  );
  const recognized = new Map<string, { concept: string; listedOn: string }>(); // purchase key → the sheet row that lists it
  const paid = new Map<string, string>(); // adjustment key → the sheet it paid
  const recorded: PlanTransaction[] = [];
  let carriesSkipped = 0;

  const record = (sheet: ParentsSheet, item: ParentsItem, lines: PlanLine[], description: string) => recorded.push({
    key: `${KEY}:${item.cell.address}`, type: 'OBLIGATION_RECOGNITION', effectiveDate: sheet.startsOn, description, lines,
  });

  // Purchases the debt sheet put on their account, recognized on the sheet that lists
  // them; future sheets count too, since they list what the open cycle charged.
  const listed = new Set<ParentsItem>();
  for (const sheet of workbook.sheets) {
    for (const item of sheet.items.filter((i) => i.side === 'THEY' && !isCarry(i))) {
      const atoms = atomsOf(item);
      const purchase = purchases.find((tx) => !recognized.has(tx.key)
        && sameAmount(amountOn(tx, receivable) ?? 0n, atoms) && daysBetween(tx.effectiveDate, sheet.startsOn) <= LISTED_WITHIN_DAYS);
      if (!purchase) continue;
      recognized.set(purchase.key, { concept: item.concept, listedOn: sheet.startsOn });
      listed.add(item);
    }
  }
  // A purchase the sheets charged in two parts (1/2 and 2/2, or two months at once).
  const unlistedItems = workbook.sheets.flatMap((sheet) => sheet.items
    .filter((item) => item.side === 'THEY' && !isCarry(item) && !listed.has(item))
    .map((item) => ({ item, startsOn: sheet.startsOn })));
  for (const purchase of purchases.filter((tx) => !recognized.has(tx.key))) {
    const atoms = amountOn(purchase, receivable) ?? 0n;
    const near = unlistedItems.filter(({ item, startsOn }) => !listed.has(item) && daysBetween(startsOn, purchase.effectiveDate) <= LISTED_WITHIN_DAYS + 15);
    const parts = near.flatMap((a, i) => near.slice(i + 1)
      .filter((b) => baseConcept(a.item.concept) === baseConcept(b.item.concept) && sameAmount(atomsOf(a.item) + atomsOf(b.item), atoms))
      .map((b) => [a, b] as const))[0];
    if (!parts) continue;
    const [first, second] = parts;
    recognized.set(purchase.key, { concept: `${first.item.concept} + ${second.item.concept}`, listedOn: second.startsOn > first.startsOn ? second.startsOn : first.startsOn });
    listed.add(first.item);
    listed.add(second.item);
  }

  for (const { sheet, next, endsOn } of imported) {
    for (const item of sheet.items) {
      if (isCarry(item)) { carriesSkipped++; continue; }
      const atoms = atomsOf(item);
      if (atoms === 0n || listed.has(item)) continue;
      if (item.side === 'YOU') {
        record(sheet, item, [
          { account: ACCOUNT.expense, amountAtoms: atoms, category: 'FIXED' },
          { account: party, amountAtoms: -atoms },
        ], `${item.concept} · owed to ${config.party} (${sheet.name})`);
        continue;
      }
      record(sheet, item, [
        { account: party, amountAtoms: atoms },
        { account: ACCOUNT.expense, amountAtoms: -atoms, category: 'ADJUSTMENT' },
      ], `${item.concept} · ${config.party} owes you (${sheet.name})`);
    }

    // The payment: one adjustment of that amount, or two of the same cell that add up to it.
    const payment = sheetPayment(sheet, next);
    // Less than a cent is what rounding the workbook's halves left: nothing was paid.
    if (sameAmount(payment, 0n)) continue;
    const theyPay = payment < 0n;
    const wanted = theyPay ? -payment : payment;
    const inWindow = (tx: PlanTransaction) => !paid.has(tx.key)
      && tx.effectiveDate >= addDays(sheet.startsOn, -PAID_BEFORE_DAYS) && tx.effectiveDate <= addDays(endsOn, PAID_AFTER_DAYS);
    // What a term paid toward the sheet: an outflow pays them, an inflow is them paying you.
    const toward = (tx: PlanTransaction) => (theyPay ? 1n : -1n) * (amountOn(tx, available) ?? 0n);
    const candidates = adjustments.filter(inWindow).toSorted((a, b) => daysBetween(a.effectiveDate, sheet.startsOn) - daysBetween(b.effectiveDate, sheet.startsOn));
    const forward = candidates.filter((tx) => toward(tx) > 0n);
    const cellOf = (tx: PlanTransaction) => tx.key.split('#')[0];
    const total = (txs: readonly PlanTransaction[]) => sum(txs.map(toward));
    // One term; else two of the same cell; else (2023, settled row by row) three of the same cell, either way.
    const single = forward.find((tx) => sameAmount(toward(tx), wanted));
    const pair = single ? undefined : forward.flatMap((a, i) => forward.slice(i + 1)
      .filter((b) => cellOf(a) === cellOf(b) && sameAmount(total([a, b]), wanted)).map((b) => [a, b]))[0];
    const triple = single || pair ? undefined : candidates.flatMap((a, i) => candidates.slice(i + 1).flatMap((b, j) => candidates.slice(i + j + 2)
      .filter((c) => cellOf(a) === cellOf(b) && cellOf(b) === cellOf(c) && sameAmount(total([a, b, c]), wanted)).map((c) => [a, b, c])))[0];
    const found = single ? [single] : pair ?? triple ?? [];
    if (found.length === 0) {
      warnings.push({ address: `parents!${sheet.name}`, message: `${theyPay ? 'They paid you' : 'You paid'} ${formatAtoms(wanted)} for it, but no balance!E adjustment of that amount is near` });
    }
    for (const tx of found) paid.set(tx.key, sheet.name);
  }

  // Rewrite what the debt and balance sheets planned, then add what is new.
  const transactions = plan.transactions.map((tx): PlanTransaction => {
    const listing = recognized.get(tx.key);
    if (listing) return { ...tx, description: `${listing.concept} · ${config.party} owes you · ${tx.description}` };
    const paidSheet = paid.get(tx.key);
    if (!paidSheet) return tx;
    const atoms = amountOn(tx, available) ?? 0n;
    const theyPaid = atoms > 0n;
    return {
      ...tx,
      type: theyPaid ? 'REIMBURSEMENT' : 'SETTLEMENT',
      description: `${theyPaid ? `${config.party} pays you` : `You pay ${config.party}`} (${paidSheet}) · ${tx.key.split(':').at(-1)}`,
      lines: [{ account: { code: available }, amountAtoms: atoms }, { account: party, amountAtoms: -atoms }],
    };
  });
  const unlisted = purchases.filter((tx) => !recognized.has(tx.key) && tx.effectiveDate <= until)
    .map((tx) => ({ address: tx.key.split(':').at(-1) ?? tx.key, date: tx.effectiveDate, atoms: amountOn(tx, receivable) ?? 0n }));

  // Even on a date: whatever the history left on their account is corrected to zero.
  // A recognized purchase counts on the date of the sheet that lists it, which is
  // when it was settled, not on its card's closing date.
  const all = [...transactions, ...recorded];
  const countsOn = (tx: PlanTransaction) => recognized.get(tx.key)?.listedOn ?? tx.effectiveDate;
  const correctionAtoms = config.evenOn === undefined ? null
    : -sum(all.filter((tx) => countsOn(tx) <= (config.evenOn ?? '')).map((tx) => amountOn(tx, receivable) ?? 0n));
  const correction: PlanTransaction[] = config.evenOn && correctionAtoms ? [{
    key: `${KEY}:even`, type: 'CORRECTION', effectiveDate: config.evenOn,
    description: `Even with ${config.party}: what the workbooks never reconciled`,
    lines: [{ account: party, amountAtoms: correctionAtoms }, { account: ACCOUNT.expense, amountAtoms: -correctionAtoms, category: 'ADJUSTMENT' }],
  }] : [];

  // What you owe them from the cutoff on, recorded by charge-due when due.
  const obligations: PlanSchedule[] = config.obligations.flatMap((o) => o.days.map((day) => ({
    key: `${KEY}:obligation:${o.concept}:${day}`, type: 'RECURRING' as const, card: '', cashAccount: available,
    concept: o.concept, status: 'ACTIVE' as const, startsOn: addDays(until, 1),
    recurring: { expectedAtoms: numberToAtoms(o.amountMxn), expectedDay: day, autoPay: false, payeeParty: config.party },
    occurrences: [],
  })));

  return {
    plan: {
      ...plan,
      transactions: [...all, ...correction],
      schedules: [...plan.schedules, ...obligations],
      warnings: [...plan.warnings, ...warnings],
    },
    report: {
      sheets: imported.length,
      recognized: [...recognized.values()].filter((r) => r.listedOn <= until).length,
      recorded: { theyOwe: recorded.filter((tx) => (amountOn(tx, receivable) ?? 0n) > 0n).length, youOwe: recorded.filter((tx) => (amountOn(tx, receivable) ?? 0n) < 0n).length },
      settlements: paid.size,
      carriesSkipped,
      unlisted,
      correctionAtoms,
      expectedAtoms: sum([...all, ...correction].filter((tx) => tx.effectiveDate <= until).map((tx) => amountOn(tx, receivable) ?? 0n)),
    },
  };
}
