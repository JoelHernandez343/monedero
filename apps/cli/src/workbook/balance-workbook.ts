import ExcelJS from 'exceljs';
import { FormulaError, type Resolve } from './formula.ts';

/** One input cell: its formula (without "=") when it has one, and its computed value. */
export interface CellInput {
  address: string;
  formula?: string;
  value: number | null;
}

export interface DebtRow {
  row: number;
  period: string;
  account: string;
  /** Input columns: C monthly_spending, D transport, E food, F deferred, G fixed, H external, M prepaid. */
  cells: Record<DebtInputColumn, CellInput>;
  /** N subtotal_debt as computed by the workbook, for comparison. */
  subtotalDebt: number | null;
  /** I fixed_future + J budget + K simulation: projections the workbook adds into N. */
  projected: number;
}

export const DEBT_INPUT_COLUMNS = ['C', 'D', 'E', 'F', 'G', 'H', 'M'] as const;
export type DebtInputColumn = (typeof DEBT_INPUT_COLUMNS)[number];

export interface BalanceRow {
  row: number;
  date: string;
  /** B debit, C and D reserved envelopes, E adjustment, F credit payment, G left, H envelopes & left. */
  cells: Record<'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H', CellInput>;
  comment: string | null;
}

export interface DeferredRow {
  row: number;
  periods: number;
  start: string;
  concept: string;
  account: string;
  status: string;
  amount: number;
  perPeriod: number;
}

export interface FixedRow {
  row: number;
  concept: string;
  card: string;
  amount: number;
  day: number | null;
  shared: number | null;
  status: string;
  autoPay: boolean;
}

export interface BalanceWorkbook {
  debt: DebtRow[];
  balance: BalanceRow[];
  deferred: DeferredRow[];
  fixed: FixedRow[];
  /** Computed value of any cell, e.g. resolve("deferred!H2"); used by formulas. */
  resolve: Resolve;
}

/** A cell's date as YYYY-MM-DD, also when a formula computes it (e.g. =A2+14). */
function isoDate(cell: ExcelJS.Cell): string | null {
  const value = cell.formula !== undefined ? cell.result : cell.value;
  return value instanceof Date ? value.toISOString().slice(0, 10) : null;
}

export function numberOf(cell: ExcelJS.Cell): number | null {
  const value = cell.formula !== undefined ? cell.result : cell.value;
  return typeof value === 'number' ? value : null;
}

export function textOf(cell: ExcelJS.Cell): string {
  const value = cell.formula !== undefined ? cell.result : cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && 'richText' in value) return value.richText.map((part) => part.text).join('');
  return String(value).trim();
}

export function input(sheet: ExcelJS.Worksheet, address: string): CellInput {
  const cell = sheet.getCell(address);
  const formula = typeof cell.formula === 'string' ? cell.formula : undefined;
  return { address: `${sheet.name}!${address}`, ...(formula ? { formula } : {}), value: numberOf(cell) };
}

function requireSheet(workbook: ExcelJS.Workbook, name: string): ExcelJS.Worksheet {
  const sheet = workbook.getWorksheet(name);
  if (!sheet) throw new Error(`balance.xlsx has no "${name}" sheet`);
  return sheet;
}

export async function readBalanceWorkbook(path: string): Promise<BalanceWorkbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const debtSheet = requireSheet(workbook, 'debt');
  const balanceSheet = requireSheet(workbook, 'balance');
  const deferredSheet = requireSheet(workbook, 'deferred');
  const fixedSheet = requireSheet(workbook, 'fixed');

  const debt: DebtRow[] = [];
  debtSheet.eachRow((row, r) => {
    const period = isoDate(row.getCell('A'));
    const account = textOf(row.getCell('B'));
    if (r === 1 || !period || !account) return;
    debt.push({
      row: r,
      period,
      account,
      cells: Object.fromEntries(DEBT_INPUT_COLUMNS.map((col) => [col, input(debtSheet, `${col}${r}`)])) as DebtRow['cells'],
      subtotalDebt: numberOf(row.getCell('N')),
      projected: ['I', 'J', 'K'].reduce((sum, col) => sum + (numberOf(row.getCell(col)) ?? 0), 0),
    });
  });

  const balance: BalanceRow[] = [];
  balanceSheet.eachRow((row, r) => {
    const date = isoDate(row.getCell('A'));
    if (r === 1 || !date) return;
    const cells = Object.fromEntries((['B', 'C', 'D', 'E', 'F', 'G', 'H'] as const)
      .map((col) => [col, input(balanceSheet, `${col}${r}`)])) as BalanceRow['cells'];
    balance.push({ row: r, date, cells, comment: textOf(row.getCell('K')) || null });
  });

  const deferred: DeferredRow[] = [];
  deferredSheet.eachRow((row, r) => {
    const start = isoDate(row.getCell('B'));
    const periods = numberOf(row.getCell('A'));
    const amount = numberOf(row.getCell('G'));
    if (r === 1 || !start || !periods || amount === null) return;
    deferred.push({
      row: r,
      periods,
      start,
      concept: textOf(row.getCell('D')),
      account: textOf(row.getCell('E')),
      status: textOf(row.getCell('F')),
      amount,
      perPeriod: numberOf(row.getCell('H')) ?? amount / periods,
    });
  });

  const fixed: FixedRow[] = [];
  fixedSheet.eachRow((row, r) => {
    const concept = textOf(row.getCell('A'));
    const amount = numberOf(row.getCell('C'));
    if (r === 1 || !concept || amount === null) return;
    fixed.push({
      row: r,
      concept,
      card: textOf(row.getCell('B')),
      amount,
      day: numberOf(row.getCell('D')),
      shared: numberOf(row.getCell('E')),
      status: textOf(row.getCell('G')),
      autoPay: row.getCell('H').value === true,
    });
  });

  const resolve: Resolve = (ref) => {
    const [sheetName, address] = ref.split('!') as [string, string];
    const sheet = workbook.getWorksheet(sheetName);
    if (!sheet) throw new FormulaError(`Unknown sheet in ${ref}`);
    const cell = sheet.getCell(address);
    const value = numberOf(cell);
    if (value !== null) return value;
    if (cell.value === null || cell.value === undefined) return 0; // empty cells count as zero, as in Excel
    throw new FormulaError(`${ref} is not a number`);
  };

  return { debt, balance, deferred, fixed, resolve };
}
