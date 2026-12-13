import { Box, Text, renderToString } from 'ink';
import { api } from '../../api.ts';
import { addDays } from '../../dates.ts';
import { cardForWorkbookName, ENVELOPE_COLUMNS, workbookConfig } from '../../import/config.ts';
import { formatAtoms } from '../../money.ts';
import { Table, type Column } from '../../ui/table.tsx';
import { readBalanceWorkbook } from '../../workbook/balance-workbook.ts';
import { numberToAtoms } from '../../workbook/formula.ts';
import { balanceWorkbookPath, loadPlan } from './import.ts';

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
  // A debt row's date is the day before its cycle starts (the previous closing).
  const apiCycles = new Map(debt.map((row) => [`${row.account}|${addDays(row.starts_on, -1)}`, row]));

  const cycles: CycleComparison[] = workbook.debt
    .filter((row) => row.period <= until && cardForWorkbookName(row.account))
    .map((row) => {
      const account = cardForWorkbookName(row.account)!.name;
      const apiRow = apiCycles.get(`${account}|${row.period}`);
      return {
        account,
        closesOn: apiRow?.closes_on ?? '—',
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
        // Only the configured columns: the others are not imported, so the API has none of their money.
        excelTotal: columns.reduce((sum, column) => sum + atoms(row.cells[column].value), atoms(row.cells.G.value)),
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
  parents?: ParentsComparison;
}

/** The balance with the parents workbook's person, and what the workbooks never reconciled. */
export interface ParentsComparison {
  party: string;
  sheets: number;
  /** The date you were even, when configured. */
  evenOn: string | null;
  /** Their balance in the API on the cutoff, and what the workbooks say it should be: what came after you were even. */
  now: { api: bigint; expected: bigint };
  correction: bigint | null;
  /** Sheets whose payment no balance!E adjustment matches. */
  unpaid: { address: string; message: string }[];
  /** Purchases on their account that no sheet lists. */
  unlisted: { address: string; date: string; atoms: bigint }[];
}

/** What the parents workbook left unreconciled, and their balance in the API. */
async function compareParents(dir: string, until: string): Promise<ParentsComparison | undefined> {
  const { parents: config, accounts } = workbookConfig();
  const { plan, parents } = await loadPlan(dir, until);
  if (!config || !parents) return undefined;
  const balanceOn = async (date: string) => BigInt((await api.balances(date)).find((b) => b.code === accounts.receivable)?.balance_atoms ?? '0');
  return {
    party: config.party,
    sheets: parents.sheets,
    evenOn: config.evenOn ?? null,
    now: { api: await balanceOn(until), expected: parents.expectedAtoms },
    correction: parents.correctionAtoms,
    unpaid: plan.warnings.filter((w) => w.address.startsWith('parents!') && w.message.includes('paid')),
    unlisted: parents.unlisted,
  };
}

export async function compareWithWorkbook(dir: string, options: { until: string; all: boolean }): Promise<ComparisonReport> {
  const [{ cycles, fortnights }, parents] = await Promise.all([compare(dir, options.until), compareParents(dir, options.until)]);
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
    ...(parents ? { parents } : {}),
  };
}

function ParentsView({ parents: p }: { parents: ParentsComparison }) {
  const words = (atoms: bigint) => (atoms === 0n ? 'even' : atoms > 0n ? `${p.party} owes you ${formatAtoms(atoms)}` : `you owe ${p.party} ${formatAtoms(-atoms)}`);
  const nowOk = !differs(p.now.api, p.now.expected);
  return (
    <Box flexDirection="column" marginTop={1}>
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} alignSelf="flex-start">
        <Text bold color="cyan">{`PARENTS WORKBOOK (${p.party}, ${p.sheets} sheets)`}</Text>
        <Text>{'Now'.padEnd(38)}<Text bold color={nowOk ? 'green' : 'red'}>{words(p.now.api)}</Text>{nowOk ? ' ✓' : `  (the workbooks say ${words(p.now.expected)})`}</Text>
        {p.evenOn && <Text dimColor>{`  even on ${p.evenOn}; since then, what the next sheets list`}</Text>}
        {p.correction !== null && <Text>{'Correction (never reconciled)'.padEnd(38)}<Text bold>{formatAtoms(p.correction)}</Text></Text>}
      </Box>
      <Table title="Payments not found in balance!E" rows={p.unpaid} empty="None 🎉" columns={[
        { header: 'Sheet', width: 22, value: (w) => w.address.replace(/^parents!/, '') },
        { header: 'What the sheet says', width: 80, value: (w) => w.message },
      ]} />
      <Table title={`On their account but on no sheet (${formatAtoms(p.unlisted.reduce((sum, u) => sum + u.atoms, 0n))})`} rows={p.unlisted} empty="None 🎉" columns={[
        { header: 'Date', width: 10, value: (u) => u.date },
        { header: 'Cell', width: 18, value: (u) => u.address },
        { header: 'Amount', width: 12, align: 'right', value: (u) => formatAtoms(u.atoms) },
      ]} />
    </Box>
  );
}

export const renderComparison = (report: ComparisonReport) => renderToString(<ComparisonView report={report} />);

function ComparisonView({ report }: { report: ComparisonReport }) {
  const { cycles, fortnights, all } = report;

  const cycleColumns: Column<CycleComparison>[] = [
    { header: 'Card', width: 16, value: (c) => c.account },
    { header: 'Closes', width: 10, value: (c) => c.closesOn },
    { header: 'Cell', width: 10, value: (c) => c.address },
    { header: 'Excel N−I−J−K', width: 13, align: 'right', value: (c) => formatAtoms(c.excel) },
    { header: 'API', width: 13, align: 'right', value: (c) => formatAtoms(c.api) },
    { header: 'Δ', width: 12, align: 'right', value: (c) => delta(c.excel, c.api), color: (c) => deltaColor(c.excel, c.api) },
    { header: 'Projected', width: 12, align: 'right', value: (c) => (c.projected === 0n ? '—' : formatAtoms(c.projected)), color: () => 'gray' },
    { header: 'Pending', width: 12, align: 'right', value: (c) => (c.pending === 0n ? '—' : formatAtoms(c.pending)), color: (c) => (c.pending >= TOLERANCE ? 'yellow' : c.pending <= -TOLERANCE ? 'magenta' : undefined) },
  ];
  const fortnightColumns: Column<FortnightComparison>[] = [
    { header: 'Fortnight', width: 10, value: (f) => f.date },
    { header: 'Cell', width: 11, value: (f) => f.address },
    { header: 'Left Excel', width: 12, align: 'right', value: (f) => formatAtoms(f.excelLeft) },
    { header: 'Available API', width: 14, align: 'right', value: (f) => formatAtoms(f.apiLeft) },
    { header: 'Δ', width: 11, align: 'right', value: (f) => delta(f.excelLeft, f.apiLeft), color: (f) => deltaColor(f.excelLeft, f.apiLeft) },
    { header: 'Envelopes Δ', width: 11, align: 'right', value: (f) => (envelopesDiffer(f) ? formatAtoms(envelopeDelta(f)) : '✓'), color: (f) => (envelopesDiffer(f) ? 'red' : 'green') },
    { header: 'Total Excel', width: 12, align: 'right', value: (f) => formatAtoms(f.excelTotal) },
    { header: 'Total Δ', width: 11, align: 'right', value: (f) => delta(f.excelTotal, f.apiTotal), color: (f) => deltaColor(f.excelTotal, f.apiTotal) },
  ];

  const status = (label: string, { total, matching }: { total: number; matching: number }) => (
    <Text>
      {label.padEnd(38)}
      <Text bold color={matching === total ? 'green' : 'yellow'}>{`${matching}/${total} match`}</Text>
      {matching < total && <Text color="yellow">{`  · ${total - matching} differ`}</Text>}
    </Text>
  );

  return (
    <Box flexDirection="column" paddingY={1}>
      <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} alignSelf="flex-start">
        <Text bold color="cyan">EXCEL vs API</Text>
        {status('Card cycles (debt!N)', cycles)}
        <Text dimColor>{'  N without projections (I future fixed, J budget, K simulation)'}</Text>
        {status('Fortnights (Left, envelopes, total)', fortnights)}
        <Text>{'Cycles with an unpaid balance'.padEnd(38)}<Text bold>{cycles.unpaid}</Text></Text>
        <Text>{'Overpaid cycles'.padEnd(38)}<Text bold>{cycles.overpaid}</Text></Text>
      </Box>
      <Table title={all ? 'Cycles' : 'Cycles that differ'} columns={cycleColumns} rows={cycles.rows} empty="None 🎉" />
      <Table title={all ? 'Fortnights' : 'Fortnights that differ'} columns={fortnightColumns} rows={fortnights.rows} empty="None 🎉" />
      {report.parents && <ParentsView parents={report.parents} />}
    </Box>
  );
}
