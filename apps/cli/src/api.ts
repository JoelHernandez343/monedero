// Typed HTTP client for the Monedero API: one function per endpoint. Request
// bodies are the contract's inputs (amounts as strings of atoms) and every
// response is parsed with the contract's schema, so a change in the API shows
// up here as a type error or a clear message, never as a silently wrong value.
// The CLI never touches the database.
import {
  type CreateCardInput, type CreateCycleInput, type PostTransactionInput, responses,
  type CancelPurchaseInput, type ConfirmOccurrenceInput, type CreateScenarioInput, type SetBudgetInput, type CorrectTransactionInput, type CreateScheduleInput as ScheduleInput, type EditTransactionInput, type UpdateCardInput, type UpdateCycleInput,
} from '@monedero/contract';

export type {
  Account, Balance, Card, CardCycle, ChargeDueResult, Occurrence, PendingReport, CashReportRow, Category, DebtReportRow, Envelope, LedgerAccount, Party, ScheduleSummary,
  Budget, BudgetMonth, Fortnight, PartyStatement, Projection, Scenario, Spending, TransactionDetail, TransactionSummary,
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

/** The API's base URL, without a trailing slash so paths join cleanly. */
export const apiUrl = () => (process.env.MONEDERO_API_URL ?? `http://localhost:${process.env.PORT ?? 3000}`).replace(/\/+$/, '');

/** A path with its parameters encoded, so an id cannot change the route: route`/transactions/${id}`. */
const route = (texts: TemplateStringsArray, ...params: string[]) =>
  texts.reduce((url, text, i) => url + encodeURIComponent(params[i - 1] ?? '') + text);

/** JSON when the body is JSON; an error page (e.g. a 502 from a proxy) is not. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

interface Schema<T> { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { message: string } } }

async function call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, schema: Schema<T>, body?: unknown): Promise<T> {
  const response = await fetch(`${apiUrl()}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? null : JSON.stringify(body),
  }).catch(() => {
    throw new ApiError(0, null, `Cannot reach the API at ${apiUrl()}. Start it with: mise run dev`);
  });
  const text = await response.text().catch(() => '');
  const payload = parseJson(text);
  if (!response.ok) {
    const error = responses.apiError.safeParse(payload);
    const detail = error.success ? error.data.message ?? error.data.error : text.trim().slice(0, 200) || response.statusText;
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
  card: (id: string) => call('GET', route`/accounts/${id}`, responses.card),
  cardCycles: (accountId: string) => call('GET', route`/cards/${accountId}/cycles`, responses.cardCycle.array()),
  transactions: (params: { limit?: number; offset?: number; from?: string; to?: string; includeReversed?: boolean } = {}) =>
    call('GET', `/transactions${query({ ...params, includeReversed: params.includeReversed ? 'true' : undefined })}`, responses.transactionSummary.array()),
  transaction: (id: string) => call('GET', route`/transactions/${id}`, responses.transactionDetail),
  schedules: () => call('GET', '/schedules', responses.scheduleSummary.array()),
  occurrences: (params: { state?: string; from?: string; to?: string } = {}) =>
    call('GET', `/occurrences${query(params)}`, responses.scheduledOccurrence.array()),
  balances: (asOf?: string) => call('GET', `/balances${query({ asOf })}`, responses.balance.array()),
  spending: (month: string) => call('GET', `/spending${query({ month })}`, responses.spending.array()),
  cashReport: () => call('GET', '/reports/cash', responses.cashReportRow.array()),
  pending: (asOf: string, days?: number) => call('GET', `/reports/pending${query({ asOf, days })}`, responses.pendingReport),
  budgets: () => call('GET', '/budgets', responses.budget.array()),
  setBudget: (body: SetBudgetInput) => call('POST', '/budgets', responses.budgetSet, body),
  budgetReport: (from: string, to: string) => call('GET', `/reports/budget${query({ from, to })}`, responses.budgetMonth.array()),
  /** `scenarios`: "active" (default), "none", or scenario ids separated by commas. */
  projection: (asOf: string, until?: string, scenarios?: string) =>
    call('GET', `/reports/projection${query({ asOf, until, scenarios })}`, responses.projection),
  scenarios: () => call('GET', '/scenarios', responses.scenario.array()),
  fortnights: (from: string, to: string) => call('GET', `/fortnights${query({ from, to })}`, responses.fortnight.array()),
  partyStatement: (partyId: string, from: string, to: string) =>
    call('GET', `${route`/parties/${partyId}/statement`}${query({ from, to })}`, responses.partyStatement),
  createScenario: (body: CreateScenarioInput) => call('POST', '/scenarios', responses.scenarioCreated, body),
  acceptScenario: (id: string) => call('POST', route`/scenarios/${id}/accept`, responses.scenarioUpdated, {}),
  archiveScenario: (id: string) => call('POST', route`/scenarios/${id}/archive`, responses.scenarioUpdated, {}),
  activateScenario: (id: string) => call('POST', route`/scenarios/${id}/activate`, responses.scenarioUpdated, {}),
  debtReport: () => call('GET', '/reports/debt', responses.debtReportRow.array()),

  createCard: (body: CreateCardInput) => call('POST', '/accounts', responses.cardCreated, body),
  createCycle: (body: CreateCycleInput) => call('POST', '/card-cycles', responses.cycleCreated, body),
  createSchedule: (body: ScheduleInput) => call('POST', '/schedules', responses.scheduleCreated, body),
  syncSchedules: (until: string) => call('POST', '/schedules/sync', responses.schedulesSynced, { until }),
  chargeDue: (until: string) => call('POST', '/schedules/charge-due', responses.chargeDueResult, { until }),
  cancelSchedule: (id: string) => call('POST', route`/schedules/${id}/cancel`, responses.scheduleCancelled, {}),
  cancelPurchase: (id: string, body: CancelPurchaseInput) => call('POST', route`/schedules/${id}/cancel-purchase`, responses.purchaseCancelled, body),
  confirmOccurrence: (id: string, body: ConfirmOccurrenceInput) => call('POST', route`/occurrences/${id}/confirm`, responses.transactionPosted, body),
  postTransaction: (body: PostTransactionInput) => call('POST', '/transactions', responses.transactionPosted, body),
  reverseTransaction: (id: string) => call('POST', route`/transactions/${id}/reverse`, responses.transactionPosted, {}),
  editTransaction: (id: string, body: EditTransactionInput) => call('PATCH', route`/transactions/${id}`, responses.transactionDetail, body),
  correctTransaction: (id: string, body: CorrectTransactionInput) => call('POST', route`/transactions/${id}/correct`, responses.transactionCorrected, body),
  updateCard: (id: string, body: UpdateCardInput) => call('PATCH', route`/accounts/${id}`, responses.card, body),
  updateCycle: (id: string, body: UpdateCycleInput) => call('PATCH', route`/card-cycles/${id}`, responses.cycleUpdated, body),
};
