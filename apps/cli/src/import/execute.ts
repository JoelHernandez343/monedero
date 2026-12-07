import { api, ApiError, type Category, type LedgerAccount, type Party } from '../api.ts';
import type { ImportPlan, LedgerRef, PlanTransaction } from './plan.ts';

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

/** Sends the plan to the API. Every step is idempotent, so an import can be repeated. */
export async function executePlan(plan: ImportPlan, onProgress: (progress: ImportProgress) => void): Promise<ImportResult> {
  const result: ImportResult = {
    created: { cards: 0, cycles: 0, schedules: 0, transactions: 0 },
    existing: { cards: 0, cycles: 0, schedules: 0, transactions: 0 },
    failures: [],
  };
  const count = (kind: keyof ImportResult['created'], created: boolean) => { result[created ? 'created' : 'existing'][kind]++; };

  const [ledgerAccounts, categories, parties] = await Promise.all([
    api.get<LedgerAccount[]>('/ledger-accounts'),
    api.get<Category[]>('/categories'),
    api.get<Party[]>('/parties'),
  ]);
  const codeToId = new Map(ledgerAccounts.map((a) => [a.code, a.id]));
  const categoryToId = new Map(categories.map((c) => [c.code, c.id]));
  const partyToId = new Map(parties.map((p) => [p.display_name, p.id]));

  // Cards
  const cards = new Map<string, { financialAccountId: string; ledgerAccountId: string }>();
  for (const [i, card] of plan.cards.entries()) {
    onProgress({ stage: 'Tarjetas', done: i, total: plan.cards.length });
    const response = await api.post<{ financialAccountId: string; ledgerAccountId: string; created: boolean }>('/accounts', {
      name: card.name,
      type: 'CREDIT_CARD',
      creditLimitAtoms: card.limitAtoms,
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
    const response = await api.post<{ cycleId: string; created: boolean }>('/card-cycles', {
      accountId: cards.get(cycle.card)!.financialAccountId,
      startsOn: cycle.startsOn,
      closesOn: cycle.closesOn,
      dueOn: cycle.dueOn,
    });
    cycles.set(`${cycle.card}|${cycle.closesOn}`, response.cycleId);
    count('cycles', response.created);
  }, () => onProgress({ stage: 'Ciclos', done: ++done, total: plan.cycles.length }));

  // Schedules
  const occurrences = new Map<string, string>(); // `${scheduleKey}|${sequenceNo}` → occurrence id
  done = 0;
  await inParallel(plan.schedules, async (schedule) => {
    const { sharedWithParty, ...recurring } = schedule.recurring ?? {};
    const response = await api.post<{ created: boolean; occurrences: { id: string; sequenceNo: number }[] }>('/schedules', {
      type: schedule.type,
      idempotencyKey: schedule.key,
      accountId: cards.get(schedule.card)!.financialAccountId,
      concept: schedule.concept,
      status: schedule.status,
      startsOn: schedule.startsOn,
      ...(schedule.endsOn ? { endsOn: schedule.endsOn } : {}),
      ...(schedule.installment ? { installment: { ...schedule.installment, roundingMode: 'LAST_ABSORBS' } } : {}),
      ...(schedule.recurring ? {
        recurring: {
          direction: 'OUTFLOW', cadence: 'MONTHLY', ...recurring,
          ...(sharedWithParty ? { sharedWithPartyId: partyToId.get(sharedWithParty) } : {}),
        },
      } : {}),
      occurrences: schedule.occurrences,
    });
    for (const occurrence of response.occurrences) occurrences.set(`${schedule.key}|${occurrence.sequenceNo}`, occurrence.id);
    count('schedules', response.created);
  }, () => onProgress({ stage: 'MSI y cargos fijos', done: ++done, total: plan.schedules.length }));

  // Transactions
  const ledgerId = (ref: LedgerRef) => {
    const id = 'card' in ref ? cards.get(ref.card)?.ledgerAccountId : codeToId.get(ref.code);
    if (!id) throw new Error(`Unknown ledger account ${JSON.stringify(ref)}`);
    return id;
  };
  const toRequest = (tx: PlanTransaction) => ({
    type: tx.type,
    effectiveDate: tx.effectiveDate,
    description: tx.description,
    idempotencyKey: tx.key,
    entries: tx.lines.map((line) => ({
      ledgerAccountId: ledgerId(line.account),
      amountAtoms: line.amountAtoms,
      ...(line.category ? { categoryId: categoryToId.get(line.category) } : {}),
      ...(line.cycle ? { cardCycleId: cycles.get(`${line.cycle.card}|${line.cycle.closesOn}`) } : {}),
    })),
    ...(tx.fulfills ? { fulfillsOccurrenceId: occurrences.get(`${tx.fulfills.scheduleKey}|${tx.fulfills.sequenceNo}`) } : {}),
  });

  done = 0;
  await inParallel(plan.transactions, async (tx) => {
    try {
      const response = await api.post<{ created: boolean }>('/transactions', toRequest(tx));
      count('transactions', response.created);
    } catch (error) {
      result.failures.push({ key: tx.key, message: error instanceof ApiError || error instanceof Error ? error.message : String(error) });
    }
  }, () => onProgress({ stage: 'Transacciones', done: ++done, total: plan.transactions.length }));

  return result;
}
