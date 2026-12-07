// Thin HTTP client for the Monedero API. The CLI never touches the database.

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

// bigint has no JSON form: send it as a string of atoms, the API's money format.
const toJson = (body: unknown) => JSON.stringify(body, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${apiUrl()}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? null : toJson(body),
    });
  } catch {
    throw new ApiError(0, null, `Cannot reach the API at ${apiUrl()}. Start it with: mise run dev`);
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload && typeof payload === 'object' && 'message' in payload ? String(payload.message) : JSON.stringify(payload);
    throw new ApiError(response.status, payload, `${method} ${path} → ${response.status}: ${detail}`);
  }
  return payload as T;
}

export const api = {
  get: <T>(path: string) => call<T>('GET', path),
  post: <T>(path: string, body: unknown) => call<T>('POST', path, body),
};

// --- Response shapes (money fields are strings of atoms) -------------------------

export interface LedgerAccount { id: string; code: string; account_class: string; role: string; financial_account_id: string | null }
export interface Category { id: string; parent_id: string | null; code: string; display_name: string }
export interface Party { id: string; kind: string; display_name: string }
export interface Account {
  id: string; stable_name: string; account_type: string; credit_limit_atoms: string | null; closing_day: number | null;
  payment_window_days: number | null;
  ledger_account_id: string | null; ledger_account_code: string | null; role: string | null;
}
export interface Balance { id: string; code: string; display_name: string | null; account_class: string; role: string; balance_atoms: string }
export interface DebtReportRow {
  id: string; account: string; starts_on: string; closes_on: string; due_on: string;
  monthly_spending: string; transport: string; food: string; deferred: string; fixed: string; external: string;
  subtotal: string; prepaid: string; subtotal_debt: string; payments: string; pending: string;
}
export interface Schedule {
  id: string; schedule_type: string; concept: string; status: string; account: string; starts_on: string;
  total_amount_atoms: string | null; expected_amount_atoms: string | null; cadence: string | null;
  fulfilled: number; pending: number; pending_atoms: string; next_due_on: string | null;
}
export interface TransactionSummary { id: string; transaction_type: string; effective_date: string; description: string; amount_atoms: string }
export interface Spending { category_id: string | null; code: string | null; display_name: string | null; spent_atoms: string }
export interface Envelope { code: string; name: string | null; balance: string }
export interface CashReportRow {
  date: string; income: string; adjustments: string; card_payments: string;
  available: string; envelopes: Envelope[]; total: string;
}
export interface Cycle { id: string; starts_on: string; closes_on: string; due_on: string; pending_atoms: string }
