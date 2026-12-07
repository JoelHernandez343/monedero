import { randomUUID } from 'node:crypto';
import { useEffect, useState, type ReactNode } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import { api, apiUrl } from '../api.ts';
import { expenseAccounts, expenseCategories, recordExpense } from '../expenses.ts';
import { addMonths, today } from '../dates.ts';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';
import { Table } from './table.tsx';

type View = 'menu' | 'balances' | 'cards' | 'spending' | 'schedules' | 'transactions' | 'expense';

const MENU: { view: Exclude<View, 'menu'>; label: string; hint: string }[] = [
  { view: 'balances', label: 'Balances', hint: 'Cash with its envelopes, card debt, and what you are owed' },
  { view: 'cards', label: 'Cards', hint: 'Cycles of each card: debt, payments, and pending' },
  { view: 'spending', label: 'Monthly spending', hint: 'By category; ←→ changes the month' },
  { view: 'schedules', label: 'MSI and fixed charges', hint: 'Active plans and what is left to pay' },
  { view: 'transactions', label: 'Latest transactions', hint: 'The 20 most recent transactions' },
  { view: 'expense', label: 'Record an expense', hint: 'Paid with a card or cash' },
];

/** Loads data for a view; `reload` changes when the view must fetch again. */
function useApi<T>(load: () => Promise<T>, deps: unknown[]): { data?: T; error?: string } {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    let active = true;
    setState({});
    load().then((data) => active && setState({ data }), (error: Error) => active && setState({ error: error.message }));
    return () => { active = false; };
  }, deps);
  return state;
}

function Loading({ error, children }: { error?: string | undefined; children?: ReactNode }) {
  if (error) return <Text color="red">{`Error: ${error}`}</Text>;
  return children ? <>{children}</> : <Text dimColor>Loading…</Text>;
}

function Footer({ keys }: { keys: string }) {
  return <Box marginTop={1}><Text dimColor>{keys}</Text></Box>;
}

// --- Views -------------------------------------------------------------------------

function Menu({ index }: { index: number }) {
  return (
    <Box flexDirection="column">
      {MENU.map((item, i) => (
        <Box key={item.view}>
          <Text color="cyan">{i === index ? '❯ ' : '  '}</Text>
          <Box width={22}><Text bold={i === index} dimColor={i !== index}>{item.label}</Text></Box>
          {i === index && <Text dimColor>{item.hint}</Text>}
        </Box>
      ))}
      <Footer keys="↑↓ choose · enter open · q quit" />
    </Box>
  );
}

function Balances() {
  const { data, error } = useApi(() => api.balances(), []);
  const rows = (data ?? []).filter((b) => b.balance_atoms !== '0' && !b.code.startsWith('income') && !b.code.startsWith('expense') && !b.code.startsWith('equity'));
  return (
    <Loading error={error}>
      {data && (
        <Table title="BALANCES" rows={rows} columns={[
          { header: 'Account', width: 30, value: (b) => b.display_name ?? b.code },
          // Liabilities are credit-normal: show card debt as a positive amount owed.
          { header: 'Balance', width: 16, align: 'right', value: (b) => formatAtoms(b.code.startsWith('liability') ? -BigInt(b.balance_atoms) : BigInt(b.balance_atoms)) },
          { header: '', width: 12, value: (b) => (b.code.startsWith('liability') ? 'owed' : b.code.includes('receivable') ? 'owed to you' : '') },
        ]} />
      )}
    </Loading>
  );
}

function Cards({ index }: { index: number }) {
  const accounts = useApi(() => api.accounts(), []);
  const debt = useApi(() => api.debtReport(), []);
  const cards = (accounts.data ?? []).filter((a) => a.account_type === 'CREDIT_CARD');
  const card = cards[Math.min(index, cards.length - 1)];
  const cycles = (debt.data ?? []).filter((row) => row.account === card?.stable_name).slice(-12);
  return (
    <Loading error={accounts.error ?? debt.error}>
      {accounts.data && debt.data && (
        <Box flexDirection="column">
          <Text>
            {cards.map((c) => (
              <Text key={c.id} {...(c.id === card?.id ? { color: 'cyan', bold: true } : { dimColor: true })}>{` ${c.stable_name} `}</Text>
            ))}
          </Text>
          {card && <Text dimColor>{`Limit ${card.credit_limit_atoms ? formatAtoms(card.credit_limit_atoms) : '—'} · closes on day ${card.closing_day ?? '—'}`}</Text>}
          <Table title="LAST 12 CYCLES" rows={cycles} columns={[
            { header: 'Closes', width: 10, value: (r) => r.closes_on },
            { header: 'Spending', width: 12, align: 'right', value: (r) => formatAtoms(r.monthly_spending) },
            { header: 'MSI', width: 11, align: 'right', value: (r) => formatAtoms(r.deferred) },
            { header: 'Fixed', width: 10, align: 'right', value: (r) => formatAtoms(r.fixed) },
            { header: 'Owed to you', width: 11, align: 'right', value: (r) => formatAtoms(r.external) },
            { header: 'Debt', width: 12, align: 'right', value: (r) => formatAtoms(r.subtotal_debt) },
            { header: 'Paid', width: 12, align: 'right', value: (r) => formatAtoms(r.payments) },
            { header: 'Pending', width: 12, align: 'right', value: (r) => formatAtoms(r.pending),
              color: (r) => (BigInt(r.pending) >= 100n ? 'yellow' : BigInt(r.pending) <= -100n ? 'magenta' : 'green') },
          ]} />
        </Box>
      )}
    </Loading>
  );
}

function SpendingView({ month }: { month: string }) {
  const { data, error } = useApi(() => api.spending(month), [month]);
  const total = (data ?? []).reduce((sum, row) => sum + BigInt(row.spent_atoms), 0n);
  return (
    <Loading error={error}>
      {data && (
        <Box flexDirection="column">
          <Table title={`SPENDING IN ${month}`} rows={data} empty="No spending this month" columns={[
            { header: 'Category', width: 24, value: (r) => r.display_name ?? 'No category' },
            { header: 'Spent', width: 14, align: 'right', value: (r) => formatAtoms(r.spent_atoms) },
            { header: '%', width: 6, align: 'right', value: (r) => (total === 0n ? '' : `${(BigInt(r.spent_atoms) * 100n / total).toString()}%`) },
          ]} />
          <Text bold>{`${'Total'.padEnd(24)}  ${formatAtoms(total).padStart(14)}`}</Text>
        </Box>
      )}
    </Loading>
  );
}

function Schedules() {
  const { data, error } = useApi(() => api.schedules(), []);
  const msi = (data ?? []).filter((s) => s.schedule_type === 'INSTALLMENT' && s.pending > 0);
  const fixed = (data ?? []).filter((s) => s.schedule_type === 'RECURRING' && s.status === 'ACTIVE');
  return (
    <Loading error={error}>
      {data && (
        <Box flexDirection="column">
          <Table title="MSI WITH INSTALLMENTS TO PAY" rows={msi} empty="None" columns={[
            { header: 'Concept', width: 26, value: (s) => s.concept },
            { header: 'Card', width: 16, value: (s) => s.account },
            { header: 'Paid', width: 8, align: 'right', value: (s) => `${s.fulfilled}/${s.fulfilled + s.pending}` },
            { header: 'Left to pay', width: 12, align: 'right', value: (s) => formatAtoms(s.pending_atoms) },
            { header: 'Next', width: 10, value: (s) => s.next_due_on ?? '—' },
          ]} />
          <Table title="ACTIVE FIXED CHARGES" rows={fixed} empty="None" columns={[
            { header: 'Concept', width: 26, value: (s) => s.concept },
            { header: 'Card', width: 16, value: (s) => s.account },
            { header: 'Amount', width: 12, align: 'right', value: (s) => formatAtoms(s.expected_amount_atoms ?? '0') },
          ]} />
        </Box>
      )}
    </Loading>
  );
}

function Transactions() {
  const { data, error } = useApi(() => api.transactions({ limit: 20 }), []);
  return (
    <Loading error={error}>
      {data && (
        <Table title="LATEST TRANSACTIONS" rows={data} columns={[
          { header: 'Date', width: 10, value: (t) => t.effective_date },
          { header: 'Type', width: 17, value: (t) => t.transaction_type },
          { header: 'Amount', width: 13, align: 'right', value: (t) => formatAtoms(t.amount_atoms) },
          { header: 'Description', width: 60, value: (t) => t.description },
        ]} />
      )}
    </Loading>
  );
}

// --- Expense form ----------------------------------------------------------------

type Field = 'description' | 'amount' | 'account' | 'category' | 'date';
const FIELDS: Field[] = ['description', 'amount', 'account', 'category', 'date'];
const LABELS: Record<Field, string> = { description: 'Description', amount: 'Amount', account: 'Account', category: 'Category', date: 'Date' };

interface Option { id: string; label: string }

function ExpenseForm({ onDone }: { onDone: (message: string) => void }) {
  const accounts = useApi(() => expenseAccounts(), []);
  const categories = useApi(() => expenseCategories(), []);
  const [values, setValues] = useState({ description: '', amount: '', date: today() });
  const [accountIndex, setAccountIndex] = useState(0);
  const [categoryIndex, setCategoryIndex] = useState(0);
  const [focus, setFocus] = useState<Field>('description');
  const [status, setStatus] = useState<{ saving?: boolean; error?: string }>({});
  // One key per form, so retrying a failed save can never record the expense twice.
  const [idempotencyKey] = useState(() => `cli:${randomUUID()}`);

  const accountOptions: Option[] = (accounts.data ?? []).map((a) => ({ id: a.ledgerAccountId, label: a.label }));
  const categoryOptions: Option[] = (categories.data ?? []).map((c) => ({ id: c.id, label: c.display_name }));
  const amountAtoms = parseAmountToAtoms(values.amount);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(values.date) && new Date(`${values.date}T00:00:00Z`).toISOString().startsWith(values.date);

  const save = async () => {
    const account = accounts.data?.[accountIndex];
    const category = categoryOptions[categoryIndex];
    if (!values.description.trim() || !amountAtoms || amountAtoms <= 0n || !account || !category || !validDate) {
      return setStatus({ error: 'Fill in every field, with a positive amount and a real YYYY-MM-DD date' });
    }
    setStatus({ saving: true });
    try {
      await recordExpense({
        description: values.description.trim(), amountAtoms, account, categoryId: category.id, date: values.date, idempotencyKey,
      });
      onDone(`Recorded: ${values.description.trim()}, ${formatAtoms(amountAtoms)} on ${account.label}`);
    } catch (error) {
      setStatus({ error: (error as Error).message });
    }
  };

  useInput((input, key) => {
    if (status.saving) return;
    const index = FIELDS.indexOf(focus);
    if (key.upArrow || (key.tab && key.shift)) return setFocus(FIELDS[(index + FIELDS.length - 1) % FIELDS.length]!);
    if (key.downArrow || key.tab) return setFocus(FIELDS[(index + 1) % FIELDS.length]!);
    if (key.return) return void (focus === 'date' ? save() : setFocus(FIELDS[index + 1]!));
    if (focus === 'account' || focus === 'category') {
      const [count, set] = focus === 'account' ? [accountOptions.length, setAccountIndex] : [categoryOptions.length, setCategoryIndex];
      if (key.leftArrow) set((i) => (i + count - 1) % count);
      if (key.rightArrow) set((i) => (i + 1) % count);
      return;
    }
    if (key.backspace || key.delete) return setValues((v) => ({ ...v, [focus]: v[focus].slice(0, -1) }));
    if (input && !key.ctrl && !key.meta && !key.escape) setValues((v) => ({ ...v, [focus]: v[focus] + input }));
  });

  const row = (field: Field, content: ReactNode) => (
    <Box key={field}>
      <Text color="cyan">{focus === field ? '❯ ' : '  '}</Text>
      <Box width={13}><Text bold={focus === field} dimColor={focus !== field}>{LABELS[field]}</Text></Box>
      {content}
    </Box>
  );
  const text = (field: 'description' | 'amount' | 'date') => (
    <Text>{values[field]}{focus === field && <Text inverse> </Text>}</Text>
  );
  const select = (options: Option[], index: number, field: Field) => (
    <Text>
      <Text color={focus === field ? 'cyan' : 'gray'}>‹ </Text>
      <Text bold>{options[index]?.label ?? '—'}</Text>
      <Text color={focus === field ? 'cyan' : 'gray'}> ›</Text>
      <Text dimColor>{`  ${index + 1}/${options.length}`}</Text>
    </Text>
  );

  return (
    <Loading error={accounts.error ?? categories.error}>
      {accounts.data && categories.data && (
        <Box flexDirection="column">
          <Text bold color="cyan">RECORD AN EXPENSE</Text>
          <Box flexDirection="column" marginTop={1}>
            {row('description', text('description'))}
            {row('amount', <Text>{text('amount')}{amountAtoms !== undefined && /[+-]/.test(values.amount.slice(1)) && <Text dimColor>{`  = ${formatAtoms(amountAtoms)}`}</Text>}{values.amount && amountAtoms === undefined && <Text color="red">  invalid amount</Text>}</Text>)}
            {row('account', select(accountOptions, accountIndex, 'account'))}
            {row('category', select(categoryOptions, categoryIndex, 'category'))}
            {row('date', text('date'))}
          </Box>
          {status.saving && <Text color="yellow">Saving…</Text>}
          {status.error && <Text color="red">{status.error}</Text>}
          <Footer keys="↑↓/tab field · ←→ option · sums: 1200+350 · enter on Date saves · esc cancel" />
        </Box>
      )}
    </Loading>
  );
}

// --- App -----------------------------------------------------------------------------

export function App() {
  const { exit } = useApp();
  const [view, setView] = useState<View>('menu');
  const [menuIndex, setMenuIndex] = useState(0);
  const [cardIndex, setCardIndex] = useState(0);
  const [month, setMonth] = useState(today().slice(0, 7));
  const [notice, setNotice] = useState<string>();

  useInput((input, key) => {
    if (view === 'expense') {
      if (key.escape) setView('menu');
      return; // the form handles its own keys
    }
    if (view === 'menu') {
      if (input === 'q' || key.escape) return exit();
      if (key.upArrow) return setMenuIndex((i) => (i + MENU.length - 1) % MENU.length);
      if (key.downArrow) return setMenuIndex((i) => (i + 1) % MENU.length);
      if (key.return) { setNotice(undefined); return setView(MENU[menuIndex]!.view); }
      return;
    }
    if (input === 'q') return exit();
    if (key.escape || key.backspace) return setView('menu');
    if (view === 'cards') {
      if (key.leftArrow) setCardIndex((i) => Math.max(0, i - 1));
      if (key.rightArrow) setCardIndex((i) => i + 1);
    }
    if (view === 'spending') {
      if (key.leftArrow) setMonth((m) => addMonths(`${m}-01`, -1).slice(0, 7));
      if (key.rightArrow) setMonth((m) => addMonths(`${m}-01`, 1).slice(0, 7));
    }
  });

  return (
    <Box flexDirection="column" paddingY={1}>
      <Box marginBottom={1}>
        <Text bold color="cyan">MONEDERO</Text>
        <Text dimColor>{`  ${apiUrl()}`}</Text>
      </Box>
      {notice && view === 'menu' && <Box marginBottom={1}><Text color="green">{`✓ ${notice}`}</Text></Box>}
      {view === 'menu' && <Menu index={menuIndex} />}
      {view === 'balances' && <Balances />}
      {view === 'cards' && <Cards index={cardIndex} />}
      {view === 'spending' && <SpendingView month={month} />}
      {view === 'schedules' && <Schedules />}
      {view === 'transactions' && <Transactions />}
      {view === 'expense' && <ExpenseForm onDone={(message) => { setNotice(message); setView('menu'); }} />}
      {view !== 'menu' && view !== 'expense' && (
        <Footer keys={view === 'cards' ? '←→ card · esc back · q quit' : view === 'spending' ? '←→ month · esc back · q quit' : 'esc back · q quit'} />
      )}
    </Box>
  );
}

export async function runInteractive(): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive mode needs a terminal. See monedero --help for the commands.');
  }
  await render(<App />).waitUntilExit();
}
