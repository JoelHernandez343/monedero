import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ExcelJS from 'exceljs';
import { api, type CashReportRow, type DebtReportRow } from '../../api.ts';
import { addDays } from '../../dates.ts';
import { cards, ENVELOPE_COLUMNS, workbookConfig } from '../../import/config.ts';
import { atomsToNumber } from '../../money.ts';
import { outputDir } from '../../paths.ts';

const MONEY_FORMAT = '#,##0.00;[Red]-#,##0.00';
const cardOrder = (name: string) => cards().findIndex((card) => card.name === name);

/** Header row in bold, frozen, with widths. */
function header(sheet: ExcelJS.Worksheet, columns: { header: string; width: number }[]) {
  sheet.columns = columns.map(({ header, width }) => ({ header, width }));
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
}

/**
 * The workbook's debt sheet: same columns A–P, computed by the API. Projection
 * columns (I fixed_future, J budget, K simulation) stay empty; L and N keep their
 * formulas. Q and R add what the workbook never had: payments and what is pending.
 */
function debtSheet(workbook: ExcelJS.Workbook, rows: DebtReportRow[]) {
  const sheet = workbook.addWorksheet('debt');
  header(sheet, [
    { header: 'period', width: 12 }, { header: 'account', width: 18 }, { header: 'montly_spending', width: 15 },
    { header: 'transport', width: 11 }, { header: 'food', width: 11 }, { header: 'deferred', width: 11 },
    { header: 'fixed', width: 11 }, { header: 'external', width: 11 }, { header: 'fixed_future', width: 12 },
    { header: 'budget', width: 10 }, { header: 'simulation', width: 11 }, { header: 'subtotal', width: 12 },
    { header: 'prepaid', width: 11 }, { header: 'subtotal_debt', width: 14 }, { header: 'total', width: 10 },
    { header: 'overbudget?', width: 12 }, { header: 'payments (API)', width: 15 }, { header: 'pending (API)', width: 14 },
  ]);
  const sorted = [...rows].sort((a, b) => a.closes_on.localeCompare(b.closes_on) || cardOrder(a.account) - cardOrder(b.account));
  sorted.forEach((row, i) => {
    const r = i + 2;
    const n = (atoms: string) => atomsToNumber(atoms);
    sheet.addRow([
      // The workbook dates a cycle by the previous closing, the day before it starts.
      new Date(`${addDays(row.starts_on, -1)}T00:00:00Z`), row.account,
      n(row.monthly_spending), n(row.transport), n(row.food), n(row.deferred), n(row.fixed), n(row.external),
      null, null, null,
      { formula: `SUM(C${r}:K${r})`, result: n(row.subtotal) },
      n(row.prepaid),
      { formula: `L${r}-M${r}`, result: n(row.subtotal_debt) },
      null, null,
      n(row.payments), n(row.pending),
    ]);
  });
  sheet.getColumn(1).numFmt = 'yyyy-mm-dd';
  for (let col = 3; col <= 18; col++) sheet.getColumn(col).numFmt = MONEY_FORMAT;
}

/**
 * The workbook's balance sheet: one row per date with cash movements. B, E, and F
 * are the day's movements; C, D, and G the envelope balances; G and H keep the
 * workbook's formulas, so the file recomputes like the original.
 */
function balanceSheet(workbook: ExcelJS.Workbook, rows: CashReportRow[]) {
  const sheet = workbook.addWorksheet('balance');
  // Envelope columns C and D hold the envelopes the workbook configuration maps to them.
  const { envelopes } = workbookConfig().accounts;
  const [first, second] = ENVELOPE_COLUMNS.map((column) => {
    const code = envelopes[column];
    const name = rows.at(-1)?.envelopes.find((e) => e.code === code)?.name;
    return { code, header: name ?? code ?? `Envelope ${column}` };
  }) as [{ code?: string; header: string }, { code?: string; header: string }];
  header(sheet, [
    { header: 'Payment Date', width: 13 }, { header: 'Debit Amount', width: 14 }, { header: first.header, width: 12 },
    { header: second.header, width: 12 }, { header: 'Adjustment', width: 12 }, { header: 'Credit Payment', width: 15 },
    { header: 'Left', width: 12 }, { header: 'Envelopes & left', width: 16 },
  ]);
  rows.forEach((row, i) => {
    const r = i + 2;
    const n = (atoms: string) => atomsToNumber(atoms);
    const envelope = (code: string | undefined) => n(row.envelopes.find((e) => e.code === code)?.balance ?? '0');
    // B = previous saving & left + this date's income, as in the workbook.
    const debit = i === 0 ? n(row.income) : { formula: `H${r - 1}+${n(row.income)}`, result: n(rows[i - 1]!.total) + n(row.income) };
    sheet.addRow([
      new Date(`${row.date}T00:00:00Z`), debit, envelope(first.code), envelope(second.code), n(row.adjustments), n(row.card_payments),
      { formula: `B${r}-C${r}+E${r}+F${r}-D${r}`, result: n(row.available) },
      { formula: `G${r}+C${r}+D${r}`, result: n(row.total) },
    ]);
  });
  sheet.getColumn(1).numFmt = 'yyyy-mm-dd';
  for (let col = 2; col <= 8; col++) sheet.getColumn(col).numFmt = MONEY_FORMAT;
}

/** Default target: <output>/exports/balance-YYYYMMDD-HHMMSS.xlsx, in local time like db:backup. */
function defaultFile(): string {
  const now = new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  return join(outputDir(), 'exports', `balance-${stamp}.xlsx`);
}

/** Where the workbook went and how many rows each sheet got. */
export interface ExportReport { file: string; cycles: number; cashDates: number }

export async function exportWorkbook(target: string | undefined): Promise<ExportReport> {
  const file = target ?? defaultFile();
  mkdirSync(dirname(file), { recursive: true });
  const [debt, cash] = await Promise.all([api.debtReport(), api.cashReport()]);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Monedero';
  debtSheet(workbook, debt);
  balanceSheet(workbook, cash);
  await workbook.xlsx.writeFile(file);
  return { file, cycles: debt.length, cashDates: cash.length };
}

export const renderExport = (report: ExportReport) =>
  `\n  ${report.file}: ${report.cycles} cycles (debt) and ${report.cashDates} dates with cash movements (balance)\n`;
