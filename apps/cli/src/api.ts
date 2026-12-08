// Typed HTTP client for the Monedero API: one function per endpoint. Request
// bodies are the contract's inputs (amounts as strings of atoms) and every
// response is parsed with the contract's schema, so a change in the API shows
// up here as a type error or a clear message, never as a silently wrong value.
// The CLI never touches the database.
import {
  type CreateCardInput, type CreateCycleInput, type CreateScheduleInput, type PostTransactionInput, responses,
  type UpdateCardInput, type UpdateCycleInput,
} from '@monedero/contract';

export type {
  Account, Balance, Card, CardCycle, CashReportRow, Category, DebtReportRow, Envelope, LedgerAccount, Party, ScheduleSummary,
  Spending, TransactionSummary,
} from '@monedero/contract';

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(status: number, body: unknown, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

export const apiUrl = () => process.env.MONEDERO_API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;

interface Schema<T> { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } } }

async function call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, schema: Schema<T>, body?: unknown): Promise<T> {
  const response = await fetch(`${apiUrl()}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
  }).catch(() => {
    throw new ApiError(0, null, `Cannot reach the API at ${apiUrl()}. Start it with: mise run dev`);
  });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = responses.apiError.safeParse(payload);
    const detail = error.success ? error.data.message ?? error.data.error : JSON.stringify(payload);
    throw new ApiError(response.status, payload, `${method} ${path} → ${response.status}: ${detail}`);
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new ApiError(response.status, payload, `${method} ${path} answered something the contract does not allow: ${parsed.error.message}`);
  }
  return parsed.data;
}

const query = (params: Record<string, string | number | undefined>) => {
  const entries = Object.entries(params).flatMap(([key, value]): [string, string][] => (value === undefined ? [] : [[key, String(value)]]));
  return entries.length === 0 ? '' : `?${new URLSearchParams(entries)}`;
};

export const api = {
  ledgerAccounts: () => call('GET', '/ledger-accounts', responses.ledgerAccount.array()),
  parties: () => call('GET', '/parties', responses.party.array()),
  categories: () => call('GET', '/categories', responses.category.array()),
  accounts: () => call('GET', '/accounts', responses.account.array()),
  card: (id: string) => call('GET', `/accounts/${id}`, responses.card),
  cardCycles: (accountId: string) => call('GET', `/cards/${accountId}/cycles`, responses.cardCycle.array()),
  transactions: (params: { limit?: number; offset?: number; from?: string; to?: string } = {}) =>
    call('GET', `/transactions${query(params)}`, responses.transactionSummary.array()),
  schedules: () => call('GET', '/schedules', responses.scheduleSummary.array()),
  balances: (asOf?: string) => call('GET', `/balances${query({ asOf })}`, responses.balance.array()),
  spending: (month: string) => call('GET', `/spending${query({ month })}`, responses.spending.array()),
  cashReport: () => call('GET', '/reports/cash', responses.cashReportRow.array()),
  debtReport: () => call('GET', '/reports/debt', responses.debtReportRow.array()),

  createCard: (body: CreateCardInput) => call('POST', '/accounts', responses.cardCreated, body),
  createCycle: (body: CreateCycleInput) => call('POST', '/card-cycles', responses.cycleCreated, body),
  createSchedule: (body: CreateScheduleInput) => call('POST', '/schedules', responses.scheduleCreated, body),
  postTransaction: (body: PostTransactionInput) => call('POST', '/transactions', responses.transactionPosted, body),
  updateCard: (id: string, body: UpdateCardInput) => call('PATCH', `/accounts/${id}`, responses.card, body),
  updateCycle: (id: string, body: UpdateCycleInput) => call('PATCH', `/card-cycles/${id}`, responses.cycleUpdated, body),
};
