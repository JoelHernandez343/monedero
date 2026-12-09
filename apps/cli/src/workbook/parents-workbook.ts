import ExcelJS from 'exceljs';
import { type CellInput, input, textOf } from './balance-workbook.ts';

// The parents-balance workbook: one sheet per fortnight (or per period, when
// several fortnights were settled together), with what they owe in A/B, what you
// owe in C/D, and their totals. See .work/docs/parents_balance_spec.md.

export interface ParentsItem {
  /** THEY: they owe you (columns A/B). YOU: you owe them (columns C/D). */
  side: 'THEY' | 'YOU';
  concept: string;
  cell: CellInput;
}

export interface ParentsSheet {
  name: string;
  startsOn: string;
  /** The last date a sheet names, for a period like 141026-301126; else null. */
  endsOn: string | null;
  items: ParentsItem[];
}

export interface ParentsWorkbook {
  sheets: ParentsSheet[];
  /** Sheets that are not a fortnight, by name. */
  ignored: string[];
}

/** Years of the sheets named without one (ddmm): the first ones, in 2023. */
const FIRST_YEAR = 2023;

/** A date in a sheet name: ddmm, dmmyy (6/02/24 as 60224), or ddmmyy. */
function nameDate(part: string, year?: number): string | undefined {
  const digits = /^\d+$/.test(part) ? part : '';
  const [day, month, yy] = digits.length === 4 ? [digits.slice(0, 2), digits.slice(2), undefined]
    : digits.length === 5 ? [digits.slice(0, 1), digits.slice(1, 3), digits.slice(3)]
      : digits.length === 6 ? [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)]
        : [undefined, undefined, undefined];
  if (!day || !month) return undefined;
  const fullYear = yy === undefined ? year ?? FIRST_YEAR : 2000 + Number(yy);
  const date = `${fullYear}-${month}-${day.padStart(2, '0')}`;
  return Number.isNaN(Date.parse(`${date}T00:00:00Z`)) ? undefined : date;
}

/** The dates a sheet name holds: 301126, 141026-301126, or 0606_n_2006. */
export function sheetDates(name: string): { startsOn: string; endsOn: string | null } | undefined {
  const [first, ...rest] = name.split(/-|_n_/);
  const startsOn = first ? nameDate(first) : undefined;
  if (!startsOn) return undefined;
  const last = rest.at(-1);
  const endsOn = last ? nameDate(last, Number(startsOn.slice(0, 4))) ?? null : null;
  return { startsOn, endsOn };
}

function readSheet(sheet: ExcelJS.Worksheet): ParentsItem[] | undefined {
  const rows = Array.from({ length: sheet.rowCount }, (_, i) => i + 1);
  const header = rows.find((r) => textOf(sheet.getCell(`C${r}`)).startsWith('Deuda de Joel'));
  if (header === undefined) return undefined;
  const total = rows.find((r) => r > header && textOf(sheet.getCell(`A${r}`)).toLowerCase().startsWith('total'));
  if (total === undefined) return undefined;
  return rows
    .filter((r) => r > header && r < total)
    .flatMap((r) => (['THEY', 'YOU'] as const).flatMap((side) => {
      const [label, amount] = side === 'THEY' ? ['A', 'B'] : ['C', 'D'];
      const cell = input(sheet, `${amount}${r}`);
      return cell.value === null ? [] : [{ side, concept: textOf(sheet.getCell(`${label}${r}`)), cell }];
    }));
}

export async function readParentsWorkbook(path: string): Promise<ParentsWorkbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const sheets: ParentsSheet[] = [];
  const ignored: string[] = [];
  for (const sheet of workbook.worksheets) {
    const dates = sheetDates(sheet.name);
    const items = dates ? readSheet(sheet) : undefined;
    if (dates && items) sheets.push({ name: sheet.name, ...dates, items });
    else if (sheet.name !== 'name') ignored.push(sheet.name);
  }
  return { sheets: sheets.toSorted((a, b) => a.startsOn.localeCompare(b.startsOn)), ignored };
}
