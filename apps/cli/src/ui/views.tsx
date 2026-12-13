import { useState, type ReactNode } from 'react';
import { Box, Text, useInput } from 'ink';
import { api, type Balance, type DebtReportRow, type Projection, type ScheduleSummary } from '../api.ts';
import { addDays, addMonths, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { loadCatalog, people } from '../movements.ts';
import { partyFortnight, partyLines } from '../commands/party.tsx';
import { CardEditForm, CorrectTransactionForm, CycleEditForm, EditTransactionForm } from './forms.tsx';
import { pageOf, useApi, useCapture } from './hooks.ts';
import { Table } from './table.tsx';

// The read-only views. Keys are the same everywhere: ↑↓ change the page (↓ older,
// ↑ newer) and ←→ change what the view is about (the card, section, month, or date).

/** A view's error, or "Loading…" until its data is `ready`, above what it shows meanwhile (e.g. its keys). */
export function Loading({ error, ready, children }: { error?: string | undefined; ready: boolean; children?: ReactNode }) {
  if (error) return <Text color="red">{`Error: ${error}`}</Text>;
  return <>{!ready && <Text dimColor>Loading…</Text>}{children}</>;
}

export function Footer({ keys }: { keys: string }) {
  return <Box marginTop={1}><Text dimColor>{keys}</Text></Box>;
}

const BACK = 'esc back · q quit';
const pageLabel = (page: number, pages: number) => (pages > 1 ? `page ${page + 1}/${pages}` : '');

/** ↑↓ paging for a view of `rowCount` rows in pages of `size`, kept on its pages. */
function usePaging(rowCount: number, size: number, isActive = true) {
  const [page, setPage] = useState(0);
  const last = Math.max(0, Math.ceil(rowCount / size) - 1);
  useInput((_input, key) => {
    if (key.downArrow) setPage((p) => Math.min(last, p + 1));
    if (key.upArrow) setPage((p) => Math.max(0, Math.min(last, p) - 1));
  }, { isActive });
  return [page, setPage] as const;
}

// --- Balances: the balance sheet row of any date ----------------------------------------

const owed = (b: Balance) => -BigInt(b.balance_atoms);

/** The workbook's balance row on a date with cash movements; ←→ travel in time. */
export function BalancesView() {
  const cash = useApi(() => api.cashReport(), []);
  const accounts = useApi(() => api.accounts(), []);
  const projection = useApi(() => api.projection(today()), []);
  const cardName = (b: Balance) => accounts.data?.find((a) => a.ledger_account_id === b.id)?.stable_name ?? b.code;
  const rows = cash.data ?? [];
  // After the last date with movements come the fortnights to come.
  const fortnights = projection.data?.fortnights ?? [];
  const last = rows.length + fortnights.length - 1;
  const [chosen, setChosen] = useState<number>();
  const index = Math.min(chosen ?? rows.length - 1, last);
  const row = rows[index];
  const fortnight = index >= rows.length ? fortnights[index - rows.length] : undefined;
  const balances = useApi(() => (row ? api.balances(row.date) : Promise.resolve([])), [row?.date]);
  useInput((_input, key) => {
    if (key.leftArrow) setChosen(Math.max(0, index - 1));
    if (key.rightArrow) setChosen(Math.min(last, index + 1));
  });

  const cards = (balances.data ?? []).filter((b) => b.role === 'CARD_LIABILITY' && b.balance_atoms !== '0');
  const receivable = (balances.data ?? []).filter((b) => b.role === 'RECEIVABLE' && b.balance_atoms !== '0');
  const line = (label: string, atoms: bigint | string, color?: string) => (
    <Text key={label}>
      {`  ${label.padEnd(26)}`}
      <Text {...(color ? { color } : {})}>{formatAtoms(atoms).padStart(15)}</Text>
    </Text>
  );

  if (fortnight && projection.data) {
    return (
      <Box flexDirection="column">
        <ProjectedFortnight fortnight={fortnight} projection={projection.data} position={`${index - rows.length + 1} of ${fortnights.length} fortnights to come`} />
        <Footer keys={`←→ earlier/later · ${BACK}`} />
      </Box>
    );
  }

  return (
    <Loading error={cash.error ?? balances.error} ready={cash.data !== undefined}>
      {cash.data && (row ? (
        <Box flexDirection="column">
          <Text>
            <Text bold color="cyan">{`BALANCES ON ${row.date}`}</Text>
            <Text dimColor>{`   ${index + 1} of ${rows.length} dates with cash movements${index === rows.length - 1 ? ' · latest, → fortnights to come' : ''}`}</Text>
          </Text>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>  That day</Text>
            {line('Income', row.income)}
            {line('Adjustments', row.adjustments)}
            {line('Card payments', row.card_payments)}
          </Box>
          <Box flexDirection="column" marginTop={1}>
            <Text dimColor>  At the end of the day</Text>
            {line('Available (left)', row.available, 'green')}
            {row.envelopes.map((e) => line(e.name ?? e.code, e.balance))}
            {line('Total cash', row.total, 'cyan')}
          </Box>
          {balances.data && (
            <Box flexDirection="column" marginTop={1}>
              <Text dimColor>  Owed on cards and to you</Text>
              {cards.map((b) => line(cardName(b), owed(b), 'yellow'))}
              {receivable.map((b) => line(`${b.display_name ?? b.code.replace(/^asset:receivable:/, '')} owes you`, b.balance_atoms, 'magenta'))}
              {cards.length + receivable.length === 0 && <Text dimColor>  Nothing</Text>}
            </Box>
          )}
        </Box>
      ) : <Text dimColor>No cash movements yet</Text>)}
      <Footer keys={`←→ earlier/later date · ${BACK}`} />
    </Loading>
  );
}

/** A fortnight to come: the salary that starts it, the statements it pays, and what is left. */
function ProjectedFortnight({ fortnight: f, projection, position }: { fortnight: Projection['fortnights'][number]; projection: Projection; position: string }) {
  const line = (label: string, atoms: string | bigint, color?: string) => (
    <Text key={label}>
      {`  ${label.padEnd(30)}`}
      <Text {...(color ? { color } : {})}>{formatAtoms(atoms).padStart(15)}</Text>
    </Text>
  );
  const left = BigInt(f.left_atoms);
  return (
    <Box flexDirection="column">
      <Text>
        <Text bold color="magenta">{`${f.projected ? 'PROJECTED FORTNIGHT' : 'THIS FORTNIGHT'} ${f.starts_on} → ${f.ends_on}`}</Text>
        <Text dimColor>{`   ${position}`}</Text>
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {line(f.projected ? 'Available at the start' : `Available on ${projection.as_of}`, f.opening_atoms)}
        {line(f.projected ? 'Expected salary' : 'Expected income', f.income_atoms, 'green')}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        <Text dimColor>  Statements to pay</Text>
        {f.card_payments.length === 0 && <Text dimColor>  None</Text>}
        {f.card_payments.map((p) => line(`${p.card} (due ${p.due_on})`, `-${p.atoms}`, 'yellow'))}
        {BigInt(f.fixed_atoms) > 0n && line('Fixed charges from cash', `-${f.fixed_atoms}`, 'yellow')}
        {f.budget.map((b) => line(`Budget left for ${b.month}`, `-${b.atoms}`, 'yellow'))}
        {f.parties.filter((p) => BigInt(p.settle_atoms) > 0n).map((p) => line(`Pay ${p.party}`, `-${p.settle_atoms}`, 'yellow'))}
      </Box>
      <Box flexDirection="column" marginTop={1}>
        {line('Left at the end', f.left_atoms, left < 0n ? 'red' : 'cyan')}
        <Text dimColor>{projection.budgets.length > 0
          ? '  With what is left of each month\'s budget, paid with its last statement'
          : '  Before day-to-day spending: set a budget (monedero budget set) to project it'}</Text>
      </Box>
    </Box>
  );
}

// --- Cards: cycles of one card, 12 per page ------------------------------------------------

const CYCLES_PER_PAGE = 12;
const UPCOMING_SHOWN = 4;
const pendingColor = (row: DebtReportRow) => {
  const pending = BigInt(row.pending);
  return pending >= 100n ? 'yellow' : pending <= -100n ? 'magenta' : 'green';
};

export function CardsView() {
  // Reloads after an edit.
  const [version, setVersion] = useState(0);
  const accounts = useApi(() => api.accounts(), [version]);
  const debt = useApi(() => api.debtReport(), [version]);
  const projection = useApi(() => api.projection(today()), [version]);
  const [cardIndex, setCardIndex] = useState(0);
  const [editing, setEditing] = useState<'card' | 'cycle'>();
  const [notice, setNotice] = useState<string>();
  const cards = (accounts.data ?? []).filter((a) => a.account_type === 'CREDIT_CARD');
  const card = cards[cardIndex % Math.max(cards.length, 1)];
  const cycles = (debt.data ?? []).filter((row) => row.account === card?.stable_name).toReversed();
  const [page, setPage] = usePaging(cycles.length, CYCLES_PER_PAGE, !editing);
  useCapture(editing ? () => setEditing(undefined) : undefined);
  // ←→ wrap around the cards, and each card starts on its newest cycles; e and c edit.
  useInput((input, key) => {
    const step = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
    if (step !== 0 && cards.length > 0) {
      setCardIndex((i) => (i + step + cards.length) % cards.length);
      setPage(0);
    }
    if ((input === 'e' || input === 'c') && cards.length > 0) {
      setNotice(undefined);
      setEditing(input === 'e' ? 'card' : 'cycle');
    }
  }, { isActive: !editing });
  const done = (message: string) => { setEditing(undefined); setNotice(message); setVersion((v) => v + 1); };
  if (editing && card) {
    return editing === 'card'
      ? <CardEditForm cardId={card.id} onDone={done} />
      : <CycleEditForm financialAccountId={card.id} onDone={done} />;
  }
  const shown = pageOf(cycles, page, CYCLES_PER_PAGE);
  const upcoming = (projection.data?.cycles ?? []).filter((c) => c.account_id === card?.id);

  return (
    <Loading error={accounts.error ?? debt.error} ready={accounts.data !== undefined && debt.data !== undefined}>
      {accounts.data && debt.data && (
        <Box flexDirection="column">
          <Text>
            {cards.map((c) => (
              <Text key={c.id} {...(c.id === card?.id ? { color: 'cyan', bold: true } : { dimColor: true })}>{` ${c.stable_name} `}</Text>
            ))}
          </Text>
          {card && <Text dimColor>{`Limit ${card.credit_limit_atoms ? formatAtoms(card.credit_limit_atoms) : '—'} · closes on day ${card.closing_day ?? '—'} · ${cycles.length} cycles${card.status === 'CLOSED' ? ' · closed' : ''}`}</Text>}
          {notice && <Text color="green">{`✓ ${notice}`}</Text>}
          {page === 0 && upcoming.length > 0 && (
            <Table title={`STATEMENTS TO COME (recorded + projected, * not created yet)`} rows={upcoming.slice(0, UPCOMING_SHOWN)} columns={[
              { header: 'Closes', width: 11, value: (c) => `${c.closes_on}${c.cycle_id ? '' : '*'}` },
              { header: 'Due', width: 10, value: (c) => c.due_on },
              { header: 'Recorded', width: 12, align: 'right', value: (c) => formatAtoms(c.recorded_atoms) },
              { header: 'MSI', width: 11, align: 'right', value: (c) => formatAtoms(c.installments_atoms) },
              { header: 'Fixed', width: 10, align: 'right', value: (c) => formatAtoms(c.fixed_atoms) },
              { header: 'To pay', width: 12, align: 'right', value: (c) => formatAtoms(c.total_atoms), color: () => 'yellow' },
            ]} />
          )}
          {page === 0 && upcoming.length > UPCOMING_SHOWN && <Text dimColor>{`  …and ${upcoming.length - UPCOMING_SHOWN} more (monedero projection)`}</Text>}
          <Table title={`CYCLES, NEWEST FIRST  ${pageLabel(shown.page, shown.pages)}`} rows={shown.rows} columns={[
            { header: 'Closes', width: 10, value: (r) => r.closes_on },
            { header: 'Due', width: 10, value: (r) => r.due_on },
            { header: 'Spending', width: 12, align: 'right', value: (r) => formatAtoms(r.monthly_spending) },
            { header: 'MSI', width: 11, align: 'right', value: (r) => formatAtoms(r.deferred) },
            { header: 'Fixed', width: 10, align: 'right', value: (r) => formatAtoms(r.fixed) },
            { header: 'Owed to you', width: 11, align: 'right', value: (r) => formatAtoms(r.external) },
            { header: 'Debt', width: 12, align: 'right', value: (r) => formatAtoms(r.subtotal_debt) },
            { header: 'Paid', width: 12, align: 'right', value: (r) => formatAtoms(r.payments) },
            { header: 'Pending', width: 12, align: 'right', value: (r) => formatAtoms(r.pending), color: pendingColor },
          ]} />
        </Box>
      )}
      <Footer keys={`←→ card · ↓↑ older/newer cycles · e edit card · c edit a cycle · ${BACK}`} />
    </Loading>
  );
}

// --- Spending by month ---------------------------------------------------------------------

export function SpendingView() {
  const [month, setMonth] = useState(today().slice(0, 7));
  const { data, error } = useApi(() => api.spending(month), [month]);
  useInput((_input, key) => {
    if (key.leftArrow) setMonth((m) => addMonths(`${m}-01`, -1).slice(0, 7));
    if (key.rightArrow) setMonth((m) => addMonths(`${m}-01`, 1).slice(0, 7));
  });
  const total = (data ?? []).reduce((sum, row) => sum + BigInt(row.spent_atoms), 0n);
  return (
    <Loading error={error} ready={data !== undefined}>
      {data && (
        <Box flexDirection="column">
          <Table title={`SPENDING IN ${month}`} rows={data} empty="No spending this month" columns={[
            { header: 'Category', width: 24, value: (r) => r.display_name ?? 'No category' },
            { header: 'Spent', width: 14, align: 'right', value: (r) => formatAtoms(r.spent_atoms) },
            { header: '%', width: 6, align: 'right', value: (r) => (total === 0n ? '' : `${BigInt(r.spent_atoms) * 100n / total}%`) },
          ]} />
          <Text bold>{`${'Total'.padEnd(24)}  ${formatAtoms(total).padStart(14)}`}</Text>
        </Box>
      )}
      <Footer keys={`←→ month · ${BACK}`} />
    </Loading>
  );
}

// --- MSI and fixed charges: three sections, 12 per page ------------------------------------

const SCHEDULES_PER_PAGE = 12;

const SECTIONS: { title: string; rows: (all: ScheduleSummary[]) => ScheduleSummary[] }[] = [
  {
    title: 'Active MSI',
    rows: (all) => all.filter((s) => s.schedule_type === 'INSTALLMENT' && s.pending > 0)
      .toSorted((a, b) => (a.next_due_on ?? '').localeCompare(b.next_due_on ?? '')),
  },
  {
    title: 'MSI history',
    rows: (all) => all.filter((s) => s.schedule_type === 'INSTALLMENT' && s.pending === 0)
      .toSorted((a, b) => b.starts_on.localeCompare(a.starts_on)),
  },
  {
    title: 'Fixed charges',
    rows: (all) => all.filter((s) => s.schedule_type === 'RECURRING')
      .toSorted((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE') || a.concept.localeCompare(b.concept)),
  },
];

// --- People: the balance with someone, fortnight by fortnight -----------------------------

export function PeopleView() {
  const catalog = useApi(() => loadCatalog(), []);
  const everyone = catalog.data ? people(catalog.data) : [];
  const [personIndex, setPersonIndex] = useState(0);
  const [date, setDate] = useState(today());
  const person = everyone[personIndex % Math.max(everyone.length, 1)];
  const fortnight = useApi(() => (person ? partyFortnight(person, date) : Promise.resolve(undefined)), [person?.partyId, date]);
  useInput((input, key) => {
    const f = fortnight.data?.fortnight;
    if (key.leftArrow && f) setDate(addDays(f.starts_on, -1));
    if (key.rightArrow && f) setDate(addDays(f.ends_on, 1));
    if (input === 'p' && everyone.length > 0) setPersonIndex((i) => (i + 1) % everyone.length);
  });
  if (catalog.data && everyone.length === 0) return <Text dimColor>Nobody to show: share an expense with someone first</Text>;
  return (
    <Loading error={catalog.error ?? fortnight.error} ready={fortnight.data !== undefined}>
      {fortnight.data && (
        <Box flexDirection="column">
          {partyLines(fortnight.data).map((line, i) => <Text key={i} {...(i === 0 ? { bold: true, color: 'cyan' } : {})}>{line}</Text>)}
        </Box>
      )}
      <Footer keys={`←→ earlier/later fortnight · p next person · ${BACK}`} />
    </Loading>
  );
}

export function SchedulesView() {
  const { data, error } = useApi(() => api.schedules(), []);
  const [section, setSection] = useState(0);
  const current = SECTIONS[section]!;
  const sectionRows = current.rows(data ?? []);
  const [page, setPage] = usePaging(sectionRows.length, SCHEDULES_PER_PAGE);
  useInput((_input, key) => {
    const step = key.leftArrow ? -1 : key.rightArrow ? 1 : 0;
    if (step !== 0) {
      setSection((s) => (s + step + SECTIONS.length) % SECTIONS.length);
      setPage(0);
    }
  });
  const shown = pageOf(sectionRows, page, SCHEDULES_PER_PAGE);
  const installments = current.title !== 'Fixed charges';

  return (
    <Loading error={error} ready={data !== undefined}>
      {data && (
        <Box flexDirection="column">
          <Text>
            {SECTIONS.map((s, i) => (
              <Text key={s.title} {...(i === section ? { color: 'cyan', bold: true } : { dimColor: true })}>{` ${s.title} (${s.rows(data).length}) `}</Text>
            ))}
          </Text>
          <Table title={`${current.title.toUpperCase()}  ${pageLabel(shown.page, shown.pages)}`} rows={shown.rows} empty="None" columns={installments ? [
            { header: 'Concept', width: 28, value: (s) => s.concept },
            { header: 'Card', width: 16, value: (s) => s.account },
            { header: 'Started', width: 10, value: (s) => s.starts_on },
            { header: 'Paid', width: 7, align: 'right', value: (s) => `${s.fulfilled}/${s.installment_count ?? s.fulfilled + s.pending}` },
            { header: 'Total', width: 13, align: 'right', value: (s) => formatAtoms(s.total_amount_atoms ?? '0') },
            { header: 'Left to pay', width: 13, align: 'right', value: (s) => formatAtoms(s.pending_atoms) },
            { header: 'Next', width: 10, value: (s) => s.next_due_on ?? (s.status === 'ACTIVE' ? '—' : s.status.toLowerCase()) },
          ] : [
            { header: 'Concept', width: 28, value: (s) => s.concept },
            { header: 'Card', width: 16, value: (s) => s.account },
            { header: 'Amount', width: 13, align: 'right', value: (s) => formatAtoms(s.expected_amount_atoms ?? '0') },
            { header: 'Status', width: 10, value: (s) => s.status.toLowerCase(), color: (s) => (s.status === 'ACTIVE' ? 'green' : 'gray') },
          ]} />
        </Box>
      )}
      <Footer keys={`←→ section · ↓↑ next/previous page · ${BACK}`} />
    </Loading>
  );
}

// --- Transactions: 24 per page, a cursor, and a detail to fix one -----------------------------

const TRANSACTIONS_PER_PAGE = 24;

export function TransactionsView() {
  const [version, setVersion] = useState(0);
  const [page, setPage] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [all, setAll] = useState(false);
  const [openId, setOpenId] = useState<string>();
  const [notice, setNotice] = useState<string>();
  // One extra row says whether an older page exists.
  const { data, error } = useApi(
    () => api.transactions({ limit: TRANSACTIONS_PER_PAGE + 1, offset: page * TRANSACTIONS_PER_PAGE, includeReversed: all }),
    [page, all, version],
  );
  const rows = (data ?? []).slice(0, TRANSACTIONS_PER_PAGE);
  const hasOlder = (data?.length ?? 0) > TRANSACTIONS_PER_PAGE;
  const at = Math.min(cursor, Math.max(rows.length - 1, 0));
  useCapture(openId ? () => setOpenId(undefined) : undefined);
  // ↑↓ move the cursor and cross into the next or previous page; ←→ jump a page.
  useInput((input, key) => {
    const go = (nextPage: number, nextCursor: number) => { setPage(nextPage); setCursor(nextCursor); };
    if (key.downArrow) (at < rows.length - 1 ? setCursor(at + 1) : hasOlder && go(page + 1, 0));
    if (key.upArrow) (at > 0 ? setCursor(at - 1) : page > 0 && go(page - 1, TRANSACTIONS_PER_PAGE - 1));
    if (key.rightArrow && hasOlder) go(page + 1, 0);
    if (key.leftArrow && page > 0) go(page - 1, 0);
    if (input === 'a') { setAll((shown) => !shown); go(0, 0); }
    if (key.return && rows[at]) { setNotice(undefined); setOpenId(rows[at].id); }
  }, { isActive: !openId });

  if (openId) {
    return <TransactionDetailView id={openId} onClose={(message) => { setOpenId(undefined); setNotice(message); setVersion((v) => v + 1); }} />;
  }
  return (
    <Loading error={error} ready={data !== undefined}>
      {notice && <Text color="green">{`✓ ${notice}`}</Text>}
      {data && (
        <Table title={`TRANSACTIONS, NEWEST FIRST  page ${page + 1}${hasOlder ? '' : ' (oldest)'}${all ? ' · with reversed' : ''}`} rows={rows} columns={[
          { header: '', width: 1, value: (t) => (t.id === rows[at]?.id ? '❯' : ''), color: () => 'cyan' },
          { header: 'Date', width: 10, value: (t) => t.effective_date },
          { header: 'Type', width: 17, value: (t) => t.transaction_type },
          { header: 'Amount', width: 13, align: 'right', value: (t) => formatAtoms(t.amount_atoms) },
          { header: '', width: 8, value: (t) => (t.reversal_of_id ? 'reversal' : t.reversed_by_id ? 'reversed' : ''), color: () => 'gray' },
          { header: 'Description', width: 56, value: (t) => t.description },
        ]} />
      )}
      <Footer keys={`↑↓ move · ←→ page · enter open · a ${all ? 'hide' : 'show'} reversed · ${BACK}`} />
    </Loading>
  );
}

/** One transaction with its lines; r reverses it, e edits what describes it, c corrects it. */
function TransactionDetailView({ id, onClose }: { id: string; onClose: (message?: string) => void }) {
  const detail = useApi(() => api.transaction(id), [id]);
  const catalog = useApi(() => loadCatalog(), []);
  const [mode, setMode] = useState<'view' | 'confirm' | 'edit' | 'correct'>('view');
  const [failure, setFailure] = useState<string>();
  // esc cancels a confirmation or closes a form, back to the transaction.
  useCapture(mode === 'view' ? undefined : () => setMode('view'));
  const t = detail.data;
  const fixable = t && !t.reversal_of_id && !t.reversed_by_id;
  useInput((input) => {
    if (mode === 'confirm') {
      if (input === 'y') api.reverseTransaction(id).then(() => onClose('Reversed'), (error: Error) => { setFailure(error.message); setMode('view'); });
      if (input === 'n') setMode('view');
      return;
    }
    if (!fixable) return;
    if (input === 'r') setMode('confirm');
    if (input === 'e') setMode('edit');
    if (input === 'c') setMode('correct');
  }, { isActive: mode === 'view' || mode === 'confirm' });

  if (t && mode === 'edit') return <EditTransactionForm detail={t} onDone={(message) => onClose(message)} />;
  if (t && mode === 'correct') return <CorrectTransactionForm detail={t} onDone={(message) => onClose(message)} />;
  const categoryName = (categoryId: string | null) => catalog.data?.categories.find((c) => c.id === categoryId)?.display_name ?? '';
  return (
    <Loading error={detail.error} ready={t !== undefined}>
      {t && (
        <Box flexDirection="column">
          <Text bold color="cyan">{t.description}</Text>
          <Text dimColor>{`${t.transaction_type} · ${t.effective_date}${t.edited_at ? ` · edited ${t.edited_at.slice(0, 10)}` : ''}`}</Text>
          {t.reversal_of_id && <Text color="yellow">This is a reversal: it undoes another transaction</Text>}
          {t.reversed_by_id && <Text color="yellow">Reversed: a reversal undoes it</Text>}
          {t.fulfills_occurrence_id && <Text dimColor>Pays a scheduled MSI installment or fixed charge</Text>}
          {t.note && <Text>{`Note: ${t.note}`}</Text>}
          <Table rows={t.entries} columns={[
            { header: 'Line', width: 4, align: 'right', value: (e) => String(e.line_no) },
            { header: 'Account', width: 34, value: (e) => e.ledger_account_code },
            { header: 'Amount', width: 14, align: 'right', value: (e) => formatAtoms(e.amount_atoms) },
            { header: 'Category', width: 24, value: (e) => categoryName(e.category_id) },
          ]} />
          {failure && <Text color="red">{failure}</Text>}
          {mode === 'confirm' && <Box marginTop={1}><Text color="yellow">Reverse this transaction on its own date? y / n (esc cancels)</Text></Box>}
        </Box>
      )}
      <Footer keys={fixable ? 'r reverse · e edit · c correct (reversal + corrected version) · esc back' : 'esc back'} />
    </Loading>
  );
}
