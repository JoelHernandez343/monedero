import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir } from '../paths.ts';

/**
 * How the balance workbook maps onto Monedero: file names, credit cards, and the
 * ledger accounts its columns post to. All of it is personal, so it lives
 * outside git in workbook.json in the data folder (see paths.ts), or in the file
 * MONEDERO_WORKBOOK names; data/workbook.example.json shows the format.
 */
export interface CardDefinition {
  name: string;
  limitMxn: number;
  paymentWindowDays: number;
  /** Names used for this card in the workbook. */
  workbookNames: string[];
  /** Relative path to this card's statement JSON export (e.g. "banamex/gold.json"). */
  statementsFile?: string;
  /** Case-insensitive substrings identifying payments to this card in checking statements (e.g. CLABE or label). */
  paymentMatchers?: string[];
}

/** Balance sheet columns that hold reserved envelopes (the rest is fixed by the format). */
export const ENVELOPE_COLUMNS = ['C', 'D'] as const;
export type EnvelopeColumn = (typeof ENVELOPE_COLUMNS)[number];

export interface CheckingStatementsConfig {
  /** Relative path to the checking statement JSON export (e.g. "nu/debit.json"). */
  file: string;
  /** Map from bucket/sub-account prefix (case-insensitive) to a reserved envelope ledger code. */
  bucketEnvelopes?: Record<string, string>;
}

export interface WorkbookConfig {
  /** File names in an import folder; default: balance.xlsx and nothing pending. */
  files: {
    /** The balance workbook. */
    balance: string;
    /** Other workbooks that a later importer will read; only reported for now. */
    pending: string[];
  };
  /** Workbook cards to import, in export order; cards not listed are skipped. */
  cards: CardDefinition[];
  /** Ledger account codes (from your seed) that the workbook posts to. */
  accounts: {
    /** Cash that can be spent: the balance sheet's Left (G). */
    available: string;
    /** Reserved envelopes by balance sheet column. */
    envelopes: Partial<Record<EnvelopeColumn, string>>;
    /** What others owe you for purchases you paid (debt sheet column H). */
    receivable: string;
  };
  /** Party that pays half of the fixed charges marked as shared. */
  sharedWith?: string;
  /** Default directory containing exported statement JSON files (overridden by --statements). */
  statementsDir?: string;
  /** Checking statement JSON overlaying the balance sheet's cash movements. */
  checkingStatements?: CheckingStatementsConfig;
  /** The parents-balance workbook: what you and someone owe each other, fortnight by fortnight. */
  parents?: ParentsConfig;
}

export interface ParentsConfig {
  /** File name in an import folder, e.g. parents_balance.xlsx. */
  file: string;
  /** The party the workbook is about; its account is accounts.receivable. */
  party: string;
  /** What you owe them every fortnight from the cutoff on, e.g. an allowance on days 15 and 31. */
  obligations: { concept: string; amountMxn: number; days: number[] }[];
  /** A date you were even with them: a correction there brings the history to zero. */
  evenOn?: string;
}

const EXAMPLE_FILE = 'data/workbook.example.json';
const DEFAULT_FILES: WorkbookConfig['files'] = { balance: 'balance.xlsx', pending: [] };

const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isPositiveInteger = (value: unknown) => Number.isInteger(value) && (value as number) > 0;

function isCard(value: unknown): value is CardDefinition {
  const card = value as CardDefinition;
  return typeof card === 'object' && card !== null
    && isString(card.name)
    && isPositiveInteger(card.limitMxn)
    && isPositiveInteger(card.paymentWindowDays)
    && Array.isArray(card.workbookNames) && card.workbookNames.every(isString)
    && (card.statementsFile === undefined || isString(card.statementsFile))
    && (card.paymentMatchers === undefined || (Array.isArray(card.paymentMatchers) && card.paymentMatchers.every(isString)));
}

/** Problems in a parsed config, as readable messages; empty when it is valid. */
export function configProblems(value: unknown): string[] {
  const config = value as Partial<WorkbookConfig> | null;
  if (typeof config !== 'object' || config === null) return ['must be a JSON object'];
  const files = { ...DEFAULT_FILES, ...config.files };
  const accounts = config.accounts;
  const envelopes = accounts?.envelopes ?? {};
  return [
    ...(isString(files.balance) ? [] : ['files.balance must be a file name']),
    ...(Array.isArray(files.pending) && files.pending.every(isString) ? [] : ['files.pending must be a list of file names']),
    ...(Array.isArray(config.cards) ? [] : ['cards must be a list']),
    ...(config.cards ?? []).flatMap((card, i) =>
      (isCard(card) ? [] : [`cards[${i}] needs name, limitMxn, paymentWindowDays, and workbookNames`])),
    ...(isString(accounts?.available) ? [] : ['accounts.available must be a ledger account code']),
    ...(isString(accounts?.receivable) ? [] : ['accounts.receivable must be a ledger account code']),
    ...Object.entries(envelopes).flatMap(([column, code]) => [
      ...(ENVELOPE_COLUMNS.includes(column as EnvelopeColumn) ? [] : [`accounts.envelopes.${column}: only columns ${ENVELOPE_COLUMNS.join(' and ')} hold envelopes`]),
      ...(isString(code) ? [] : [`accounts.envelopes.${column} must be a ledger account code`]),
    ]),
    ...(config.sharedWith === undefined || isString(config.sharedWith) ? [] : ['sharedWith must be a party name']),
    ...(config.statementsDir === undefined || isString(config.statementsDir) ? [] : ['statementsDir must be a directory path']),
    ...(config.checkingStatements === undefined ? [] : checkingStatementsProblems(config.checkingStatements)),
    ...(config.parents === undefined ? [] : parentsProblems(config.parents)),
  ];
}

function checkingStatementsProblems(checking: Partial<CheckingStatementsConfig>): string[] {
  const buckets = checking.bucketEnvelopes ?? {};
  return [
    ...(isString(checking.file) ? [] : ['checkingStatements.file must be a relative file path']),
    ...Object.entries(buckets).flatMap(([name, code]) =>
      (isString(name) && isString(code) ? [] : [`checkingStatements.bucketEnvelopes.${name} must map to a ledger account code`])),
  ];
}

function parentsProblems(parents: Partial<ParentsConfig>): string[] {
  const obligations = Array.isArray(parents.obligations) ? parents.obligations : undefined;
  return [
    ...(isString(parents.file) ? [] : ['parents.file must be a file name']),
    ...(isString(parents.party) ? [] : ['parents.party must be a party name']),
    ...(obligations ? [] : ['parents.obligations must be a list']),
    ...(obligations ?? []).flatMap((o, i) => (isString(o.concept) && typeof o.amountMxn === 'number' && o.amountMxn > 0
      && Array.isArray(o.days) && o.days.length > 0 && o.days.every((day) => Number.isInteger(day) && day >= 1 && day <= 31)
      ? [] : [`parents.obligations[${i}] needs concept, amountMxn, and days (1-31)`])),
    ...(parents.evenOn === undefined || /^\d{4}-\d{2}-\d{2}$/.test(parents.evenOn) ? [] : ['parents.evenOn must be a date as YYYY-MM-DD']),
  ];
}

function readConfig(file: string): WorkbookConfig {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    throw new Error(`No workbook configuration at ${file}. Copy ${EXAMPLE_FILE} there and fill it in.`);
  }
  const parsed: unknown = JSON.parse(text);
  const problems = configProblems(parsed);
  if (problems.length > 0) throw new Error(`${file} (see ${EXAMPLE_FILE}):\n  ${problems.join('\n  ')}`);
  const config = parsed as WorkbookConfig;
  return { ...config, files: { ...DEFAULT_FILES, ...config.files } };
}

let loaded: WorkbookConfig | undefined;

/** The workbook configuration, read once on first use. */
export function workbookConfig(): WorkbookConfig {
  loaded ??= readConfig(process.env.MONEDERO_WORKBOOK || join(dataDir(), 'workbook.json'));
  return loaded;
}

export const cards = () => workbookConfig().cards;

const normalize = (name: string) =>
  name.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

export function cardForWorkbookName(name: string): CardDefinition | undefined {
  const wanted = normalize(name);
  return cards().find((card) => card.workbookNames.some((alias) => normalize(alias) === wanted));
}
