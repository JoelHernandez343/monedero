import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CardDefinition } from './config.ts';

// Reads the credit-card statement JSON files produced by financy_tools (`mise run statements`).

export interface StatementMoney {
  mxn: number;
  atoms: bigint;
}

export type StatementTransactionKind = 'charge' | 'installment_charge' | 'payment' | 'refund' | 'fee' | 'interest';

export interface StatementTransaction {
  operationDate: string;
  postingDate: string | null;
  description: string;
  category?: string;
  kind: StatementTransactionKind;
  amount: StatementMoney;
  installment?: { current: number; total: number };
}

export interface CreditCardStatement {
  sourceFile: string;
  periodStart: string;
  periodEnd: string;
  dueDate: string;
  summary: {
    previousBalance: StatementMoney;
    paymentToAvoidInterest: StatementMoney;
    creditLimit: StatementMoney;
  };
  transactions: StatementTransaction[];
  reconciliation: { ok: boolean; warnings: string[] };
}

export interface CreditCardStatementFile {
  schemaVersion: 1;
  bank: string;
  account: string;
  accountType: 'credit_card';
  currency: 'MXN';
  statements: CreditCardStatement[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ATOMS_STR = /^-?\d+$/;
const TX_KINDS = new Set<string>(['charge', 'installment_charge', 'payment', 'refund', 'fee', 'interest']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, where: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${where}: expected an object`);
  return value;
}

function requireString(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new Error(`${where}: expected a string`);
  return value;
}

function requireIsoDate(value: unknown, where: string): string {
  const text = requireString(value, where);
  if (!ISO_DATE.test(text)) throw new Error(`${where}: expected YYYY-MM-DD, got "${text}"`);
  return text;
}

function parseMoney(value: unknown, where: string): StatementMoney {
  const obj = requireRecord(value, where);
  if (typeof obj.mxn !== 'number') throw new Error(`${where}.mxn: expected a number`);
  const atomsText = requireString(obj.atoms, `${where}.atoms`);
  if (!ATOMS_STR.test(atomsText)) throw new Error(`${where}.atoms: expected integer string`);
  return { mxn: obj.mxn, atoms: BigInt(atomsText) };
}

function parseTxKind(value: unknown, where: string): StatementTransactionKind {
  const kind = requireString(value, where);
  if (!TX_KINDS.has(kind)) throw new Error(`${where}: unknown transaction kind "${kind}"`);
  if (kind === 'charge' || kind === 'installment_charge' || kind === 'payment' || kind === 'refund' || kind === 'fee' || kind === 'interest') {
    return kind;
  }
  throw new Error(`${where}: unknown transaction kind "${kind}"`);
}

function parseTransaction(value: unknown, where: string): StatementTransaction {
  const obj = requireRecord(value, where);
  const postingDate = obj.postingDate === null ? null : requireIsoDate(obj.postingDate, `${where}.postingDate`);
  const category = obj.category === undefined ? undefined : requireString(obj.category, `${where}.category`);

  let installment: { current: number; total: number } | undefined;
  if (obj.installment !== undefined) {
    const inst = requireRecord(obj.installment, `${where}.installment`);
    if (typeof inst.current !== 'number' || typeof inst.total !== 'number') {
      throw new Error(`${where}.installment: expected numeric current and total`);
    }
    installment = { current: inst.current, total: inst.total };
  }

  return {
    operationDate: requireIsoDate(obj.operationDate, `${where}.operationDate`),
    postingDate,
    description: requireString(obj.description, `${where}.description`),
    ...(category !== undefined ? { category } : {}),
    kind: parseTxKind(obj.kind, `${where}.kind`),
    amount: parseMoney(obj.amount, `${where}.amount`),
    ...(installment !== undefined ? { installment } : {}),
  };
}

function parseStatement(value: unknown, where: string): CreditCardStatement {
  const obj = requireRecord(value, where);
  const summary = requireRecord(obj.summary, `${where}.summary`);
  const rec = requireRecord(obj.reconciliation, `${where}.reconciliation`);
  if (!Array.isArray(obj.transactions)) throw new Error(`${where}.transactions: expected an array`);
  if (typeof rec.ok !== 'boolean' || !Array.isArray(rec.warnings)) {
    throw new Error(`${where}.reconciliation: expected ok and warnings`);
  }

  return {
    sourceFile: requireString(obj.sourceFile, `${where}.sourceFile`),
    periodStart: requireIsoDate(obj.periodStart, `${where}.periodStart`),
    periodEnd: requireIsoDate(obj.periodEnd, `${where}.periodEnd`),
    dueDate: requireIsoDate(obj.dueDate, `${where}.dueDate`),
    summary: {
      previousBalance: parseMoney(summary.previousBalance, `${where}.summary.previousBalance`),
      paymentToAvoidInterest: parseMoney(summary.paymentToAvoidInterest, `${where}.summary.paymentToAvoidInterest`),
      creditLimit: parseMoney(summary.creditLimit, `${where}.summary.creditLimit`),
    },
    transactions: obj.transactions.map((tx, i) => parseTransaction(tx, `${where}.transactions[${i}]`)),
    reconciliation: {
      ok: rec.ok,
      warnings: rec.warnings.map((w, i) => requireString(w, `${where}.reconciliation.warnings[${i}]`)),
    },
  };
}

export function parseCreditCardStatements(raw: unknown, sourceLabel: string = 'statements'): CreditCardStatementFile {
  const obj = requireRecord(raw, sourceLabel);
  if (obj.schemaVersion !== 1) throw new Error(`${sourceLabel}: unsupported schemaVersion`);
  if (obj.accountType !== 'credit_card') throw new Error(`${sourceLabel}: expected accountType "credit_card"`);
  if (obj.currency !== 'MXN') throw new Error(`${sourceLabel}: expected currency "MXN"`);
  if (!Array.isArray(obj.statements)) throw new Error(`${sourceLabel}.statements: expected an array`);

  return {
    schemaVersion: 1,
    bank: requireString(obj.bank, `${sourceLabel}.bank`),
    account: requireString(obj.account, `${sourceLabel}.account`),
    accountType: 'credit_card',
    currency: 'MXN',
    statements: obj.statements.map((stmt, i) => parseStatement(stmt, `${sourceLabel}.statements[${i}]`)),
  };
}

export function readCreditCardStatements(filePath: string): CreditCardStatementFile {
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  return parseCreditCardStatements(raw, filePath);
}

/** Loads statement JSONs for every configured card whose `statementsFile` exists under `statementsDir`. */
export function loadConfiguredStatements(
  cards: readonly CardDefinition[],
  statementsDir: string,
): Map<string, CreditCardStatementFile> {
  const entries = cards.flatMap((card): [string, CreditCardStatementFile][] => {
    if (!card.statementsFile) return [];
    const fullPath = resolve(statementsDir, card.statementsFile);
    if (!existsSync(fullPath)) return [];
    return [[card.name, readCreditCardStatements(fullPath)]];
  });
  return new Map(entries);
}

// --- Checking statements (e.g. Cuenta Nu, MiCuenta) ---------------------------------

export type CheckingTransactionKind = 'deposit' | 'withdrawal' | 'internal_transfer' | 'info';

export interface CheckingStatementTransaction {
  date: string;
  description: string;
  kind: CheckingTransactionKind;
  amount: StatementMoney;
  bucket?: string;
}

export interface CheckingStatement {
  sourceFile: string;
  periodStart: string;
  periodEnd: string;
  statementDate: string;
  summary: {
    openingBalance: StatementMoney;
    totalDeposits: StatementMoney;
    totalWithdrawals: StatementMoney;
    interestEarned?: StatementMoney;
    fees?: StatementMoney;
    closingBalance: StatementMoney;
  };
  transactions: CheckingStatementTransaction[];
  reconciliation: { ok: boolean; warnings: string[] };
}

export interface CheckingStatementFile {
  schemaVersion: 1;
  bank: string;
  account: string;
  accountType: 'checking';
  currency: 'MXN';
  statements: CheckingStatement[];
}

function parseCheckingTxKind(value: unknown, where: string): CheckingTransactionKind {
  const kind = requireString(value, where);
  if (kind === 'deposit' || kind === 'withdrawal' || kind === 'internal_transfer' || kind === 'info') {
    return kind;
  }
  throw new Error(`${where}: unknown checking transaction kind "${kind}"`);
}

function parseCheckingTransaction(value: unknown, where: string): CheckingStatementTransaction {
  const obj = requireRecord(value, where);
  const bucket = obj.bucket === undefined ? undefined : requireString(obj.bucket, `${where}.bucket`);
  return {
    date: requireIsoDate(obj.date, `${where}.date`),
    description: requireString(obj.description, `${where}.description`),
    kind: parseCheckingTxKind(obj.kind, `${where}.kind`),
    amount: parseMoney(obj.amount, `${where}.amount`),
    ...(bucket !== undefined ? { bucket } : {}),
  };
}

function parseCheckingStatement(value: unknown, where: string): CheckingStatement {
  const obj = requireRecord(value, where);
  const summary = requireRecord(obj.summary, `${where}.summary`);
  const rec = requireRecord(obj.reconciliation, `${where}.reconciliation`);
  if (!Array.isArray(obj.transactions)) throw new Error(`${where}.transactions: expected an array`);
  if (typeof rec.ok !== 'boolean' || !Array.isArray(rec.warnings)) {
    throw new Error(`${where}.reconciliation: expected ok and warnings`);
  }

  return {
    sourceFile: requireString(obj.sourceFile, `${where}.sourceFile`),
    periodStart: requireIsoDate(obj.periodStart, `${where}.periodStart`),
    periodEnd: requireIsoDate(obj.periodEnd, `${where}.periodEnd`),
    statementDate: requireIsoDate(obj.statementDate, `${where}.statementDate`),
    summary: {
      openingBalance: parseMoney(summary.openingBalance, `${where}.summary.openingBalance`),
      totalDeposits: parseMoney(summary.totalDeposits, `${where}.summary.totalDeposits`),
      totalWithdrawals: parseMoney(summary.totalWithdrawals, `${where}.summary.totalWithdrawals`),
      ...(summary.interestEarned !== undefined ? { interestEarned: parseMoney(summary.interestEarned, `${where}.summary.interestEarned`) } : {}),
      ...(summary.fees !== undefined ? { fees: parseMoney(summary.fees, `${where}.summary.fees`) } : {}),
      closingBalance: parseMoney(summary.closingBalance, `${where}.summary.closingBalance`),
    },
    transactions: obj.transactions.map((tx, i) => parseCheckingTransaction(tx, `${where}.transactions[${i}]`)),
    reconciliation: {
      ok: rec.ok,
      warnings: rec.warnings.map((w, i) => requireString(w, `${where}.reconciliation.warnings[${i}]`)),
    },
  };
}

export function parseCheckingStatements(raw: unknown, sourceLabel: string = 'checking-statements'): CheckingStatementFile {
  const obj = requireRecord(raw, sourceLabel);
  if (obj.schemaVersion !== 1) throw new Error(`${sourceLabel}: unsupported schemaVersion`);
  if (obj.accountType !== 'checking') throw new Error(`${sourceLabel}: expected accountType "checking"`);
  if (obj.currency !== 'MXN') throw new Error(`${sourceLabel}: expected currency "MXN"`);
  if (!Array.isArray(obj.statements)) throw new Error(`${sourceLabel}.statements: expected an array`);

  return {
    schemaVersion: 1,
    bank: requireString(obj.bank, `${sourceLabel}.bank`),
    account: requireString(obj.account, `${sourceLabel}.account`),
    accountType: 'checking',
    currency: 'MXN',
    statements: obj.statements.map((stmt, i) => parseCheckingStatement(stmt, `${sourceLabel}.statements[${i}]`)),
  };
}

export function readCheckingStatements(filePath: string): CheckingStatementFile {
  const raw: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
  return parseCheckingStatements(raw, filePath);
}
