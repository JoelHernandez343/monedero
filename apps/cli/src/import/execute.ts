import { api, ApiError } from '../api.ts';
import type { CreateScheduleInput, PostTransactionInput } from '@monedero/contract';
import type { ImportPlan, LedgerRef, PlanSchedule, PlanTransaction } from './plan.ts';

export interface ImportProgress {
  stage: string;
  done: number;
  total: number;
}

export interface ImportResult {
  created: Record<'cards' | 'cycles' | 'schedules' | 'transactions', number>;
  existing: Record<'cards' | 'cycles' | 'schedules' | 'transactions', number>;
  failures: { key: string; message: string }[];
}

const CONCURRENCY = 8;

/** `map.get(key)`, or a clear error instead of an undefined that JSON would silently drop. */
function lookup<K, V>(map: ReadonlyMap<K, V>, key: K, what: string): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`Unknown ${what}: ${String(key)}`);
  return value;
}

/** References the plan makes to the API's catalog that the catalog does not have. */
export function missingReferences(
  plan: ImportPlan,
  catalog: { accountCodes: ReadonlySet<string>; categoryCodes: ReadonlySet<string>; parties: ReadonlySet<string> },
): string[] {
  const lines = plan.transactions.flatMap((tx) => tx.lines);
  const codes = new Set(lines.flatMap((line) => ('code' in line.account ? [line.account.code] : [])));
  const categories = new Set(lines.flatMap((line) => (line.category ? [line.category] : [])));
  const parties = new Set(plan.schedules.flatMap((s) => [s.recurring?.sharedWithParty, s.recurring?.payeeParty].flatMap((name) => (name ? [name] : []))));
  const scheduleCodes = plan.schedules.flatMap((s) => (s.cashAccount ? [s.cashAccount] : []));
  return [
    ...[...new Set([...codes, ...scheduleCodes])].filter((code) => !catalog.accountCodes.has(code)).map((code) => `ledger account ${code}`),
    ...[...categories].filter((code) => !catalog.categoryCodes.has(code)).map((code) => `category ${code}`),
    ...[...parties].filter((name) => !catalog.parties.has(name)).map((name) => `party ${name}`),
  ];
}

/** Runs `work` over `items`, at most CONCURRENCY at a time. */
async function inParallel<T>(items: T[], work: (item: T) => Promise<void>, onDone: () => void): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await work(item);
      onDone();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/** A planned schedule as the API's request: amounts become strings of atoms. */
function scheduleRequest(schedule: PlanSchedule, accountId: string, partyId: (name: string) => string): CreateScheduleInput {
  const { installment, recurring } = schedule;
  return {
    type: schedule.type,
    idempotencyKey: schedule.key,
    accountId,
    concept: schedule.concept,
    status: schedule.status,
    startsOn: schedule.startsOn,
    ...(schedule.endsOn ? { endsOn: schedule.endsOn } : {}),
    ...(installment ? {
      installment: { totalAtoms: String(installment.totalAtoms), installmentCount: installment.installmentCount },
    } : {}),
    ...(recurring ? {
      recurring: {
        direction: 'OUTFLOW',
        cadence: 'MONTHLY',
        expectedAtoms: String(recurring.expectedAtoms),
        autoPay: recurring.autoPay,
        ...(recurring.expectedDay ? { expectedDay: recurring.expectedDay } : {}),
        ...(recurring.sharedWithParty ? { sharedWithPartyId: partyId(recurring.sharedWithParty) } : {}),
        ...(recurring.shareNumerator ? { shareNumerator: recurring.shareNumerator } : {}),
        ...(recurring.shareDenominator ? { shareDenominator: recurring.shareDenominator } : {}),
        ...(recurring.payeeParty ? { payeePartyId: partyId(recurring.payeeParty) } : {}),
      },
    } : {}),
    occurrences: schedule.occurrences.map((o) => ({ sequenceNo: o.sequenceNo, dueOn: o.dueOn, expectedAtoms: String(o.expectedAtoms), state: o.state })),
  };
}

/** Sends the plan to the API. Every step is idempotent, so an import can be repeated. */
export async function executePlan(plan: ImportPlan, onProgress: (progress: ImportProgress) => void): Promise<ImportResult> {
  const result: ImportResult = {
    created: { cards: 0, cycles: 0, schedules: 0, transactions: 0 },
    existing: { cards: 0, cycles: 0, schedules: 0, transactions: 0 },
    failures: [],
  };
  const count = (kind: keyof ImportResult['created'], created: boolean) => { result[created ? 'created' : 'existing'][kind]++; };

  const [ledgerAccounts, categories, parties] = await Promise.all([api.ledgerAccounts(), api.categories(), api.parties()]);
  const codeToId = new Map(ledgerAccounts.map((a) => [a.code, a.id]));
  const codeToFinancialAccount = new Map(ledgerAccounts.flatMap((a) => (a.financial_account_id ? [[a.code, a.financial_account_id] as const] : [])));
  const categoryToId = new Map(categories.map((c) => [c.code, c.id]));
  const partyToId = new Map(parties.map((p) => [p.display_name, p.id]));

  // Fail before writing anything if the plan points at something the API lacks.
  const missing = missingReferences(plan, {
    accountCodes: new Set(codeToId.keys()), categoryCodes: new Set(categoryToId.keys()), parties: new Set(partyToId.keys()),
  });
  if (missing.length > 0) {
    throw new Error(`The API is missing what the import needs (check your seed and workbook.json):\n  ${missing.join('\n  ')}`);
  }

  // Cards
  const cards = new Map<string, { financialAccountId: string; ledgerAccountId: string }>();
  for (const [i, card] of plan.cards.entries()) {
    onProgress({ stage: 'Cards', done: i, total: plan.cards.length });
    const response = await api.createCard({
      name: card.name,
      type: 'CREDIT_CARD',
      creditLimitAtoms: String(card.limitAtoms),
      closingDay: card.closingDay,
      paymentWindowDays: card.paymentWindowDays,
      aliases: card.aliases.map((alias) => ({ alias, sourceSystem: 'WORKBOOK' })),
    });
    cards.set(card.name, response);
    count('cards', response.created);
  }

  // Cycles
  const cycles = new Map<string, string>();
  let done = 0;
  await inParallel(plan.cycles, async (cycle) => {
    const response = await api.createCycle({
      accountId: lookup(cards, cycle.card, 'card').financialAccountId,
      startsOn: cycle.startsOn,
      closesOn: cycle.closesOn,
      dueOn: cycle.dueOn,
    });
    cycles.set(`${cycle.card}|${cycle.closesOn}`, response.cycleId);
    count('cycles', response.created);
  }, () => onProgress({ stage: 'Cycles', done: ++done, total: plan.cycles.length }));

  // Schedules
  const occurrences = new Map<string, string>(); // `${scheduleKey}|${sequenceNo}` → occurrence id
  done = 0;
  await inParallel(plan.schedules, async (schedule) => {
    const accountId = schedule.cashAccount
      ? lookup(codeToFinancialAccount, schedule.cashAccount, 'cash account')
      : lookup(cards, schedule.card, 'card').financialAccountId;
    const response = await api.createSchedule(scheduleRequest(schedule, accountId,
      (name) => lookup(partyToId, name, 'party')));
    for (const occurrence of response.occurrences) occurrences.set(`${schedule.key}|${occurrence.sequenceNo}`, occurrence.id);
    count('schedules', response.created);
  }, () => onProgress({ stage: 'MSI and fixed charges', done: ++done, total: plan.schedules.length }));

  // Transactions
  const ledgerId = (ref: LedgerRef) =>
    ('card' in ref ? lookup(cards, ref.card, 'card').ledgerAccountId : lookup(codeToId, ref.code, 'ledger account'));
  const toRequest = (tx: PlanTransaction): PostTransactionInput => ({
    type: tx.type,
    effectiveDate: tx.effectiveDate,
    description: tx.description,
    idempotencyKey: tx.key,
    entries: tx.lines.map((line) => ({
      ledgerAccountId: ledgerId(line.account),
      amountAtoms: String(line.amountAtoms),
      ...(line.category ? { categoryId: lookup(categoryToId, line.category, 'category') } : {}),
      ...(line.cycle ? { cardCycleId: lookup(cycles, `${line.cycle.card}|${line.cycle.closesOn}`, 'card cycle') } : {}),
      ...(line.externalRef ? { externalRef: line.externalRef } : {}),
    })),
    ...(tx.fulfills ? { fulfillsOccurrenceId: lookup(occurrences, `${tx.fulfills.scheduleKey}|${tx.fulfills.sequenceNo}`, 'scheduled occurrence') } : {}),
  });

  done = 0;
  await inParallel(plan.transactions, async (tx) => {
    try {
      const response = await api.postTransaction(toRequest(tx));
      count('transactions', response.created);
    } catch (error) {
      result.failures.push({ key: tx.key, message: error instanceof ApiError || error instanceof Error ? error.message : String(error) });
    }
  }, () => onProgress({ stage: 'Transactions', done: ++done, total: plan.transactions.length }));

  return result;
}
