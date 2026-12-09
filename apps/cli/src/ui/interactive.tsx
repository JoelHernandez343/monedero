import { useMemo, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import { apiUrl } from '../api.ts';
import { FortnightWizard } from './fortnight.tsx';
import { CaptureContext } from './hooks.ts';
import {
  CancelPurchaseForm, ChargeDueForm, SettleForm, ConfirmChargeForm, EnvelopeForm, ExpenseForm, FixedChargeForm, IncomeForm, MsiForm, PaymentForm, RefundForm, ReimbursementForm,
} from './forms.tsx';
import { BalancesView, CardsView, PeopleView, SchedulesView, SpendingView, TransactionsView } from './views.tsx';

type Done = (message: string) => void;

interface Entry { label: string; hint: string; form?: boolean; render: (done: Done) => React.ReactNode }

const MENU: Entry[] = [
  { label: 'Balances', hint: 'Cash and envelopes on any date; ←→ travel in time', render: () => <BalancesView /> },
  { label: 'Cards', hint: 'Cycles of each card: debt, payments, and pending', render: () => <CardsView /> },
  { label: 'Monthly spending', hint: 'By category; ←→ changes the month', render: () => <SpendingView /> },
  { label: 'MSI and fixed charges', hint: 'Active MSI, their history, and fixed charges', render: () => <SchedulesView /> },
  { label: 'Transactions', hint: 'Every transaction, newest first', render: () => <TransactionsView /> },
  { label: 'People', hint: 'What you and someone owe each other, fortnight by fortnight', render: () => <PeopleView /> },
  { label: 'Start a fortnight', hint: 'What is pending, then the deposit, gains, and what to set aside', form: true, render: (done) => <FortnightWizard onDone={done} /> },
  { label: 'Record an expense', hint: 'Paid with a card or cash; part or all may be owed to you', form: true, render: (done) => <ExpenseForm onDone={done} /> },
  { label: 'Record income', hint: 'E.g. the fortnight\'s salary', form: true, render: (done) => <IncomeForm onDone={done} /> },
  { label: 'Pay a card', hint: 'A payment applied to one statement', form: true, render: (done) => <PaymentForm onDone={done} /> },
  { label: 'Move between envelopes', hint: 'Set aside savings, or take it out', form: true, render: (done) => <EnvelopeForm onDone={done} /> },
  { label: 'Settle up with someone', hint: 'Pay what you owe them, or record what they paid you', form: true, render: (done) => <SettleForm onDone={done} /> },
  { label: 'Someone pays you back', hint: 'What they owed you', form: true, render: (done) => <ReimbursementForm onDone={done} /> },
  { label: 'Record a refund', hint: 'Money returned for a purchase', form: true, render: (done) => <RefundForm onDone={done} /> },
  { label: 'Buy on MSI', hint: 'Interest-free installments, charged cycle by cycle', form: true, render: (done) => <MsiForm onDone={done} /> },
  { label: 'Cancel an MSI purchase', hint: 'Refunded with installments kept or settled, or just untracked', form: true, render: (done) => <CancelPurchaseForm onDone={done} /> },
  { label: 'Add a fixed charge', hint: 'Monthly, automatic or paid by hand', form: true, render: (done) => <FixedChargeForm onDone={done} /> },
  { label: 'Charge what is due', hint: 'MSI installments due up to a date', form: true, render: (done) => <ChargeDueForm onDone={done} /> },
  { label: 'Confirm a fixed charge', hint: 'A fixed charge the bank charged: when, where, and how much', form: true, render: (done) => <ConfirmChargeForm onDone={done} /> },
];

function Menu({ index }: { index: number }) {
  return (
    <Box flexDirection="column">
      {MENU.map((item, i) => (
        <Box key={item.label} {...(item.form && !MENU[i - 1]?.form ? { marginTop: 1 } : {})}>
          <Text color="cyan">{i === index ? '❯ ' : '  '}</Text>
          <Box width={26}><Text bold={i === index} dimColor={i !== index}>{item.label}</Text></Box>
          {i === index && <Text dimColor>{item.hint}</Text>}
        </Box>
      ))}
      <Box marginTop={1}><Text dimColor>↑↓ choose · enter open · q quit</Text></Box>
    </Box>
  );
}

export function App() {
  const { exit } = useApp();
  const [menuIndex, setMenuIndex] = useState(0);
  const [open, setOpen] = useState<Entry>();
  const [notice, setNotice] = useState<string>();
  // Things opened inside a view (a detail, a form) get every key; esc closes the innermost.
  const captures = useRef<(() => void)[]>([]);
  const capture = useMemo(() => ({
    push: (close: () => void) => {
      captures.current = [...captures.current, close];
      return () => { captures.current = captures.current.filter((c) => c !== close); };
    },
  }), []);

  // Views and forms read their own keys; this handles going back and quitting.
  useInput((input, key) => {
    if (captures.current.length > 0) {
      if (key.escape) captures.current.at(-1)!();
      return;
    }
    if (open?.form) {
      if (key.escape) setOpen(undefined);
      return; // a form takes every other key, so typing "q" does not quit
    }
    if (open) {
      if (input === 'q') return exit();
      if (key.escape || key.backspace) setOpen(undefined);
      return;
    }
    if (input === 'q' || key.escape) return exit();
    if (key.upArrow) return setMenuIndex((i) => (i + MENU.length - 1) % MENU.length);
    if (key.downArrow) return setMenuIndex((i) => (i + 1) % MENU.length);
    if (key.return) {
      setNotice(undefined);
      setOpen(MENU[menuIndex]);
    }
  });

  return (
    <Box flexDirection="column" paddingY={1}>
      <Box marginBottom={1}>
        <Text bold color="cyan">MONEDERO</Text>
        <Text dimColor>{`  ${apiUrl()}`}</Text>
      </Box>
      {notice && !open && <Box marginBottom={1}><Text color="green">{`✓ ${notice}`}</Text></Box>}
      <CaptureContext.Provider value={capture}>
        {open ? open.render((message) => { setNotice(message); setOpen(undefined); }) : <Menu index={menuIndex} />}
      </CaptureContext.Provider>
    </Box>
  );
}

export async function runInteractive(): Promise<void> {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive mode needs a terminal. See monedero --help for the commands.');
  }
  await render(<App />).waitUntilExit();
}
