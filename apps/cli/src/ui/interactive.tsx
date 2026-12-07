import { randomUUID } from 'node:crypto';
import { useEffect, useState, type ReactNode } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import {
  api, apiUrl, type Account, type Balance, type Category, type Cycle, type DebtReportRow, type Schedule,
  type Spending, type TransactionSummary,
} from '../api.ts';
import { addDays, addMonths, today } from '../dates.ts';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';
import { Table } from './table.tsx';

type View = 'menu' | 'balances' | 'cards' | 'spending' | 'schedules' | 'transactions' | 'expense';

const MENU: { view: Exclude<View, 'menu'>; label: string; hint: string }[] = [
  { view: 'balances', label: 'Saldos', hint: 'Débito con sus sobres, deuda de tarjetas y lo que te deben' },
  { view: 'cards', label: 'Tarjetas', hint: 'Ciclos de cada tarjeta: deuda, pagos y pendiente' },
  { view: 'spending', label: 'Gasto del mes', hint: 'Por categoría; ←→ cambia de mes' },
  { view: 'schedules', label: 'MSI y cargos fijos', hint: 'Planes activos y lo que falta pagar' },
  { view: 'transactions', label: 'Últimos movimientos', hint: 'Las 20 transacciones más recientes' },
  { view: 'expense', label: 'Registrar gasto', hint: 'Un gasto con débito o tarjeta' },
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
  return children ? <>{children}</> : <Text dimColor>Cargando…</Text>;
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
      <Footer keys="↑↓ elegir · enter abrir · q salir" />
    </Box>
  );
}

function Balances() {
  const { data, error } = useApi(() => api.get<Balance[]>('/balances'), []);
  const rows = (data ?? []).filter((b) => b.balance_atoms !== '0' && !b.code.startsWith('income') && !b.code.startsWith('expense') && !b.code.startsWith('equity'));
  return (
    <Loading error={error}>
      {data && (
        <Table title="SALDOS" rows={rows} columns={[
          { header: 'Cuenta', width: 30, value: (b) => b.code },
          // Liabilities are credit-normal: show card debt as a positive amount owed.
          { header: 'Saldo', width: 16, align: 'right', value: (b) => formatAtoms(b.code.startsWith('liability') ? -BigInt(b.balance_atoms) : BigInt(b.balance_atoms)) },
          { header: '', width: 12, value: (b) => (b.code.startsWith('liability') ? 'deuda' : b.code.includes('receivable') ? 'te deben' : '') },
        ]} />
      )}
    </Loading>
  );
}

function Cards({ index }: { index: number }) {
  const accounts = useApi(() => api.get<Account[]>('/accounts'), []);
  const debt = useApi(() => api.get<DebtReportRow[]>('/reports/debt'), []);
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
          {card && <Text dimColor>{`Límite ${card.credit_limit_atoms ? formatAtoms(card.credit_limit_atoms) : '—'} · corte día ${card.closing_day ?? '—'}`}</Text>}
          <Table title="ÚLTIMOS 12 CICLOS" rows={cycles} columns={[
            { header: 'Corte', width: 10, value: (r) => r.closes_on },
            { header: 'Gasto', width: 12, align: 'right', value: (r) => formatAtoms(r.monthly_spending) },
            { header: 'MSI', width: 11, align: 'right', value: (r) => formatAtoms(r.deferred) },
            { header: 'Fijos', width: 10, align: 'right', value: (r) => formatAtoms(r.fixed) },
            { header: 'Por cobrar', width: 10, align: 'right', value: (r) => formatAtoms(r.external) },
            { header: 'Deuda', width: 12, align: 'right', value: (r) => formatAtoms(r.subtotal_debt) },
            { header: 'Pagado', width: 12, align: 'right', value: (r) => formatAtoms(r.payments) },
            { header: 'Pendiente', width: 12, align: 'right', value: (r) => formatAtoms(r.pending),
              color: (r) => (BigInt(r.pending) >= 100n ? 'yellow' : BigInt(r.pending) <= -100n ? 'magenta' : 'green') },
          ]} />
        </Box>
      )}
    </Loading>
  );
}

function SpendingView({ month }: { month: string }) {
  const { data, error } = useApi(() => api.get<Spending[]>(`/spending?month=${month}`), [month]);
  const total = (data ?? []).reduce((sum, row) => sum + BigInt(row.spent_atoms), 0n);
  return (
    <Loading error={error}>
      {data && (
        <Box flexDirection="column">
          <Table title={`GASTO DE ${month}`} rows={data} empty="Sin gastos este mes" columns={[
            { header: 'Categoría', width: 24, value: (r) => r.display_name ?? 'Sin categoría' },
            { header: 'Gasto', width: 14, align: 'right', value: (r) => formatAtoms(r.spent_atoms) },
            { header: '%', width: 6, align: 'right', value: (r) => (total === 0n ? '' : `${(BigInt(r.spent_atoms) * 100n / total).toString()}%`) },
          ]} />
          <Text bold>{`${'Total'.padEnd(24)}  ${formatAtoms(total).padStart(14)}`}</Text>
        </Box>
      )}
    </Loading>
  );
}

function Schedules() {
  const { data, error } = useApi(() => api.get<Schedule[]>('/schedules'), []);
  const msi = (data ?? []).filter((s) => s.schedule_type === 'INSTALLMENT' && s.pending > 0);
  const fixed = (data ?? []).filter((s) => s.schedule_type === 'RECURRING' && s.status === 'ACTIVE');
  return (
    <Loading error={error}>
      {data && (
        <Box flexDirection="column">
          <Table title="MSI CON MENSUALIDADES PENDIENTES" rows={msi} empty="Ninguno" columns={[
            { header: 'Concepto', width: 26, value: (s) => s.concept },
            { header: 'Tarjeta', width: 16, value: (s) => s.account },
            { header: 'Pagadas', width: 8, align: 'right', value: (s) => `${s.fulfilled}/${s.fulfilled + s.pending}` },
            { header: 'Falta', width: 12, align: 'right', value: (s) => formatAtoms(s.pending_atoms) },
            { header: 'Próxima', width: 10, value: (s) => s.next_due_on ?? '—' },
          ]} />
          <Table title="CARGOS FIJOS ACTIVOS" rows={fixed} empty="Ninguno" columns={[
            { header: 'Concepto', width: 26, value: (s) => s.concept },
            { header: 'Tarjeta', width: 16, value: (s) => s.account },
            { header: 'Monto', width: 12, align: 'right', value: (s) => formatAtoms(s.expected_amount_atoms ?? '0') },
          ]} />
        </Box>
      )}
    </Loading>
  );
}

function Transactions() {
  const { data, error } = useApi(() => api.get<TransactionSummary[]>('/transactions?limit=20'), []);
  return (
    <Loading error={error}>
      {data && (
        <Table title="ÚLTIMOS MOVIMIENTOS" rows={data} columns={[
          { header: 'Fecha', width: 10, value: (t) => t.effective_date },
          { header: 'Tipo', width: 17, value: (t) => t.transaction_type },
          { header: 'Monto', width: 13, align: 'right', value: (t) => formatAtoms(t.amount_atoms) },
          { header: 'Descripción', width: 60, value: (t) => t.description },
        ]} />
      )}
    </Loading>
  );
}

// --- Expense form ----------------------------------------------------------------

type Field = 'description' | 'amount' | 'account' | 'category' | 'date';
const FIELDS: Field[] = ['description', 'amount', 'account', 'category', 'date'];
const LABELS: Record<Field, string> = { description: 'Descripción', amount: 'Monto', account: 'Cuenta', category: 'Categoría', date: 'Fecha' };

interface Option { id: string; label: string; account?: Account }

/** The card cycle that contains `date`, creating it from the card's closing day if needed. */
async function cycleFor(card: Account, date: string): Promise<string> {
  const cycles = await api.get<Cycle[]>(`/cards/${card.id}/cycles`);
  const existing = cycles.find((c) => c.starts_on <= date && date <= c.closes_on);
  if (existing) return existing.id;
  if (!card.closing_day) throw new Error(`${card.stable_name} no tiene día de corte`);
  let closesOn = `${date.slice(0, 8)}${String(card.closing_day).padStart(2, '0')}`;
  if (closesOn < date) closesOn = addMonths(closesOn, 1);
  const created = await api.post<{ cycleId: string }>('/card-cycles', {
    accountId: card.id,
    startsOn: addDays(addMonths(closesOn, -1), 1),
    closesOn,
    dueOn: addDays(closesOn, card.payment_window_days ?? 20),
  });
  return created.cycleId;
}

function ExpenseForm({ onDone }: { onDone: (message: string) => void }) {
  const accounts = useApi(() => api.get<Account[]>('/accounts'), []);
  const categories = useApi(() => api.get<Category[]>('/categories'), []);
  const [values, setValues] = useState({ description: '', amount: '', date: today() });
  const [accountIndex, setAccountIndex] = useState(0);
  const [categoryIndex, setCategoryIndex] = useState(0);
  const [focus, setFocus] = useState<Field>('description');
  const [status, setStatus] = useState<{ saving?: boolean; error?: string }>({});
  // One key per form, so retrying a failed save can never record the expense twice.
  const [idempotencyKey] = useState(() => `cli:${randomUUID()}`);

  const accountOptions: Option[] = (accounts.data ?? [])
    .filter((a) => a.ledger_account_id && (a.account_type === 'CREDIT_CARD' || a.role === 'ENVELOPE_AVAILABLE'))
    .map((a) => ({ id: a.ledger_account_id!, label: a.account_type === 'CREDIT_CARD' ? a.stable_name : `${a.stable_name} (disponible)`, account: a }));
  const categoryOptions: Option[] = (categories.data ?? [])
    .filter((c) => !['MSI', 'ADJUSTMENT'].includes(c.code))
    .map((c) => ({ id: c.id, label: c.display_name }));
  const amountAtoms = parseAmountToAtoms(values.amount);
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(values.date);

  const save = async () => {
    const account = accountOptions[accountIndex];
    const category = categoryOptions[categoryIndex];
    if (!values.description.trim() || !amountAtoms || amountAtoms <= 0n || !account || !category || !validDate) {
      return setStatus({ error: 'Completa todos los campos con un monto positivo y una fecha AAAA-MM-DD' });
    }
    setStatus({ saving: true });
    try {
      const isCard = account.account?.account_type === 'CREDIT_CARD';
      const cardCycleId = isCard ? await cycleFor(account.account!, values.date) : undefined;
      await api.post('/transactions', {
        type: isCard ? 'PURCHASE' : 'CASH_EXPENSE',
        effectiveDate: values.date,
        description: values.description.trim(),
        idempotencyKey,
        entries: [
          { ledgerAccountId: await expenseAccountId(), amountAtoms, categoryId: category.id },
          { ledgerAccountId: account.id, amountAtoms: -amountAtoms, ...(cardCycleId ? { cardCycleId } : {}) },
        ],
      });
      onDone(`Registrado: ${values.description.trim()} por ${formatAtoms(amountAtoms)} en ${account.label}`);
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
          <Text bold color="cyan">REGISTRAR GASTO</Text>
          <Box flexDirection="column" marginTop={1}>
            {row('description', text('description'))}
            {row('amount', <Text>{text('amount')}{amountAtoms !== undefined && /[+-]/.test(values.amount.slice(1)) && <Text dimColor>{`  = ${formatAtoms(amountAtoms)}`}</Text>}{values.amount && amountAtoms === undefined && <Text color="red">  monto inválido</Text>}</Text>)}
            {row('account', select(accountOptions, accountIndex, 'account'))}
            {row('category', select(categoryOptions, categoryIndex, 'category'))}
            {row('date', text('date'))}
          </Box>
          {status.saving && <Text color="yellow">Guardando…</Text>}
          {status.error && <Text color="red">{status.error}</Text>}
          <Footer keys="↑↓/tab campo · ←→ opción · sumas: 1200+350 · enter en Fecha guarda · esc cancelar" />
        </Box>
      )}
    </Loading>
  );
}

// The general expense ledger account; categories classify the spending. Only a
// found id is cached: a failed lookup is retried on the next save.
let expenseAccount: Promise<string> | undefined;
function expenseAccountId(): Promise<string> {
  expenseAccount ??= api.get<{ id: string; code: string }[]>('/ledger-accounts').then((rows) => {
    const account = rows.find((r) => r.code === 'expense:general');
    if (!account) throw new Error('The API has no expense:general ledger account (see db/seed.sql)');
    return account.id;
  });
  expenseAccount.catch(() => { expenseAccount = undefined; });
  return expenseAccount;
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
        <Footer keys={view === 'cards' ? '←→ tarjeta · esc volver · q salir' : view === 'spending' ? '←→ mes · esc volver · q salir' : 'esc volver · q salir'} />
      )}
    </Box>
  );
}

export async function runInteractive(): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new Error('El modo interactivo necesita una terminal. Usa monedero --help para los comandos.');
  }
  await render(<App />).waitUntilExit();
}
