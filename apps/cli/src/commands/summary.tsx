import { Box, Text, renderToString } from 'ink';
import { api, type Balance, type CashReportRow, type DebtReportRow } from '../api.ts';
import { cardForWorkbookName, ENVELOPE_COLUMNS, workbookConfig } from '../import/config.ts';
import { formatAtoms } from '../money.ts';
import { Table, type Column } from '../ui/table.tsx';
import { readBalanceWorkbook } from '../workbook/balance-workbook.ts';
import { numberToAtoms } from '../workbook/formula.ts';
import { balanceWorkbookPath } from './import.ts';

/** Differences below one cent are rounding, not disagreements. */
const TOLERANCE = 100n;
const differs = (a: bigint, b: bigint) => (a > b ? a - b : b - a) >= TOLERANCE;
const delta = (excel: bigint, api: bigint) => (differs(excel, api) ? formatAtoms(api - excel) : '✓');
const deltaColor = (excel: bigint, api: bigint) => (differs(excel, api) ? 'red' : 'green');

export interface CycleComparison {
  account: string; closesOn: string; address: string; excel: bigint; projected: bigint; api: bigint; pending: bigint; matches: boolean;
}
export interface FortnightComparison {
  date: string; address: string;
  excelLeft: bigint; apiLeft: bigint; excelTotal: bigint; apiTotal: bigint;
  /** Reserved envelopes, one pair per configured column. */
  envelopes: { excel: bigint; api: bigint }[];
  matches: boolean;
}

type Envelopes = Pick<FortnightComparison, 'envelopes'>;
const envelopeDelta = (f: Envelopes) => f.envelopes.reduce((sum, e) => sum + (e.api - e.excel), 0n);
const envelopesDiffer = (f: Envelopes) => f.envelopes.some((e) => differs(e.excel, e.api));

async function compare(dir: string, until: string): Promise<{ cycles: CycleComparison[]; fortnights: FortnightComparison[] }> {
  const [workbook, debt, cash] = await Promise.all([
    readBalanceWorkbook(balanceWorkbookPath(dir)),
    api.debtReport(),
    api.cashReport(),
  ]);
  const apiCycles = new Map(debt.map((row) => [`${row.account}|${row.closes_on}`, row]));

  const cycles: CycleComparison[] = workbook.debt
    .filter((row) => row.period <= until && cardForWorkbookName(row.account))
    .map((row) => {
      const account = cardForWorkbookName(row.account)!.name;
      const apiRow = apiCycles.get(`${account}|${row.period}`);
      return {
        account,
        closesOn: row.period,
        address: `debt!N${row.row}`,
        // The workbook's N adds projections (fixed_future, remaining budget,
        // simulation); the API reports recorded debt only, so compare N minus them.
        excel: numberToAtoms((row.subtotalDebt ?? 0) - row.projected),
        projected: numberToAtoms(row.projected),
        api: BigInt(apiRow?.subtotal_debt ?? '0'),
        pending: BigInt(apiRow?.pending ?? '0'),
      };
    })
    .map((cycle) => ({ ...cycle, matches: !differs(cycle.excel, cycle.api) }));

  // The cash report has a row per date with movements; a workbook date takes the
  // balances of the last one on or before it.
  const { envelopes } = workbookConfig().accounts;
  const columns = ENVELOPE_COLUMNS.filter((column) => envelopes[column]);
  const atoms = (value: number | null) => (value === null ? 0n : numberToAtoms(value));
  const fortnights: FortnightComparison[] = workbook.balance
    .filter((row) => row.date <= until)
    .map((row) => {
      const apiRow = cash.findLast((cashRow) => cashRow.date <= row.date);
      const apiEnvelope = (code: string) => BigInt(apiRow?.envelopes.find((e) => e.code === code)?.balance ?? '0');
      return {
        date: row.date,
        address: `balance!G${row.row}`,
        excelLeft: atoms(row.cells.G.value),
        apiLeft: BigInt(apiRow?.available ?? '0'),
        envelopes: columns.map((column) => ({ excel: atoms(row.cells[column].value), api: apiEnvelope(envelopes[column]!) })),
        // The workbook's H should equal G plus its envelope columns; compare against that, not H itself.
        excelTotal: ENVELOPE_COLUMNS.reduce((sum, column) => sum + atoms(row.cells[column].value), atoms(row.cells.G.value)),
        apiTotal: BigInt(apiRow?.total ?? '0'),
      };
    })
    .map((fortnight) => ({
      ...fortnight,
      matches: !differs(fortnight.excelLeft, fortnight.apiLeft) && !envelopesDiffer(fortnight) && !differs(fortnight.excelTotal, fortnight.apiTotal),
    }));
  return { cycles, fortnights };
}

/** The workbook against the API: totals, and the rows that differ (or every row with `all`). */
export interface ComparisonReport {
  until: string;
  all: boolean;
  cycles: { total: number; matching: number; unpaid: number; overpaid: number; rows: CycleComparison[] };
  fortnights: { total: number; matching: number; rows: FortnightComparison[] };
}

export async function compareWithWorkbook(dir: string, options: { until: string; all: boolean }): Promise<ComparisonReport> {
  const { cycles, fortnights } = await compare(dir, options.until);
  const shown = <T extends { matches: boolean }>(rows: T[]) => (options.all ? rows : rows.filter((row) => !row.matches));
  return {
    until: options.until,
    all: options.all,
    cycles: {
      total: cycles.length,
      matching: cycles.filter((c) => c.matches).length,
      unpaid: cycles.filter((c) => c.pending >= TOLERANCE).length,
      overpaid: cycles.filter((c) => c.pending <= -TOLERANCE).length,
      rows: shown(cycles),
    },
    fortnights: { total: fortnights.length, matching: fortnights.filter((f) => f.matches).length, rows: shown(fortnights) },
  };
}

/** What the API holds: non-zero balances and the latest card cycles. */
export interface ApiSummary { balances: Balance[]; recentCycles: DebtReportRow[] }

export async function summarizeApi(): Promise<ApiSummary> {
  const [debt, balances] = await Promise.all([api.debtReport(), api.balances()]);
  return { balances: balances.filter((b) => b.balance_atoms !== '0'), recentCycles: debt.slice(-10) };
}

export const renderComparison = (report: ComparisonReport) => renderToString(<ComparisonView report={report} />);
export const renderApiSummary = (summary: ApiSummary) => renderToString(<ApiSummaryView summary={summary} />);

function ComparisonView({ report }: { report: ComparisonReport }) {
  const { cycles, fortnights, all } = report;

  const cycleColumns: Column<CycleComparison>[] = [
    { header: 'Tarjeta', width: 16, value: (c) => c.account },
    { header: 'Corte', width: 10, value: (c) => c.closesOn },
    { header: 'Celda', width: 10, value: (c) => c.address },
    { header: 'Excel N−I−J−K', width: 13, align: 'right', value: (c) => formatAtoms(c.excel) },
    { header: 'API', width: 13, align: 'right', value: (c) => formatAtoms(c.api) },
    { header: 'Δ', width: 12, align: 'right', value: (c) => delta(c.excel, c.api), color: (c) => deltaColor(c.excel, c.api) },
    { header: 'Proyección', width: 12, align: 'right', value: (c) => (c.projected === 0n ? '—' : formatAtoms(c.projected)), color: () => 'gray' },
    { header: 'Pendiente', width: 12, align: 'right', value: (c) => (c.pending === 0n ? '—' : formatAtoms(c.pending)), color: (c) => (c.pending >= TOLERANCE ? 'yellow' : c.pending <= -TOLERANCE ? 'magenta' : undefined) },
  ];
  const fortnightColumns: Column<FortnightComparison>[] = [
    { header: 'Quincena', width: 10, value: (f) => f.date },
    { header: 'Celda', width: 11, value: (f) => f.address },
    { header: 'Left Excel', width: 12, align: 'right', value: (f) => formatAtoms(f.excelLeft) },
    { header: 'Disponible API', width: 14, align: 'right', value: (f) => formatAtoms(f.apiLeft) },
    { header: 'Δ', width: 11, align: 'right', value: (f) => delta(f.excelLeft, f.apiLeft), color: (f) => deltaColor(f.excelLeft, f.apiLeft) },
    { header: 'Sobres Δ', width: 11, align: 'right', value: (f) => (envelopesDiffer(f) ? formatAtoms(envelopeDelta(f)) : '✓'), color: (f) => (envelopesDiffer(f) ? 'red' : 'green') },
    { header: 'G+C+D Excel', width: 12, align: 'right', value: (f) => formatAtoms(f.excelTotal) },
    { header: 'Total Δ', width: 11, align: 'right', value: (f) => delta(f.excelTotal, f.apiTotal), color: (f) => deltaColor(f.excelTotal, f.apiTotal) },
  ];

  const status = (label: string, { total, matching }: { total: number; matching: number }) => (
    <Text>
      {label.padEnd(34)}
      <Text bold color={matching === total ? 'green' : 'yellow'}>{`${matching}/${total} cuadran`}</Text>
      {matching < total && <Text color="yellow">{`  · ${total - matching} con diferencias`}</Text>}
    </Text>
  );

  return (
    <Box flexDirection="column" paddingY={1}>
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} alignSelf="flex-start">
        <Text bold color="cyan">EXCEL vs API</Text>
        {status('Ciclos de tarjeta (debt!N)', cycles)}
        <Text dimColor>{'  N sin proyecciones (I fijos futuros, J presupuesto, K simulación)'}</Text>
        {status('Quincenas (Left, sobres, total)', fortnights)}
        <Text>{'Ciclos con saldo sin pagar'.padEnd(34)}<Text bold>{cycles.unpaid}</Text></Text>
        <Text>{'Ciclos pagados de más'.padEnd(34)}<Text bold>{cycles.overpaid}</Text></Text>
      </Box>
      <Table title={all ? 'Ciclos' : 'Ciclos con diferencias'} columns={cycleColumns} rows={cycles.rows} empty="Ninguno 🎉" />
      <Table title={all ? 'Quincenas' : 'Quincenas con diferencias'} columns={fortnightColumns} rows={fortnights.rows} empty="Ninguna 🎉" />
    </Box>
  );
}

function ApiSummaryView({ summary }: { summary: ApiSummary }) {
  const { balances, recentCycles: recent } = summary;
  return (
    <Box flexDirection="column" paddingY={1}>
      <Table title="Saldos" rows={balances} columns={[
        { header: 'Cuenta', width: 30, value: (b) => b.code },
        { header: 'Saldo', width: 15, align: 'right', value: (b) => formatAtoms(b.balance_atoms) },
      ]} />
      <Table title="Últimos 10 ciclos de tarjeta" rows={recent} columns={[
        { header: 'Tarjeta', width: 16, value: (r) => r.account },
        { header: 'Corte', width: 10, value: (r) => r.closes_on },
        { header: 'Gasto', width: 12, align: 'right', value: (r) => formatAtoms(r.monthly_spending) },
        { header: 'MSI', width: 11, align: 'right', value: (r) => formatAtoms(r.deferred) },
        { header: 'Fijos', width: 11, align: 'right', value: (r) => formatAtoms(r.fixed) },
        { header: 'Deuda', width: 12, align: 'right', value: (r) => formatAtoms(r.subtotal_debt) },
        { header: 'Pendiente', width: 12, align: 'right', value: (r) => formatAtoms(r.pending) },
      ]} />
      <Text dimColor>{'\nPara comparar contra el Excel: monedero summary --workbooks <carpeta>'}</Text>
    </Box>
  );
}
