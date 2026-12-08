import { randomUUID } from 'node:crypto';
import { useState } from 'react';
import { Text } from 'ink';
import type { PostTransactionInput } from '@monedero/contract';
import { api } from '../api.ts';
import { today } from '../dates.ts';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';
import {
  type Catalog, type Choice, cardPayment, cards, cashAccounts, cycleToPay, envelopeMove, envelopes, expense,
  expenseCategories, income, incomeSources, loadCatalog, paymentSources, receivables, record, refund, reimbursement,
} from '../movements.ts';
import { type Field, Form, type Option, selected, type Values } from './form.tsx';
import { useApi } from './hooks.ts';

// One form per movement. They build requests with the same functions as the
// commands (movements.ts); only the source of the values differs.

type Done = (message: string) => void;

const NONE = '';
const categoryOptions = (catalog: Catalog): Option[] => expenseCategories(catalog).map((c) => ({ id: c.id, label: c.label }));
/** Income sources with salary first, the usual one. */
const incomeChoices = (catalog: Catalog) =>
  incomeSources(catalog).toSorted((a, b) => Number(b.label === 'salary') - Number(a.label === 'salary'));
const accountOptions = (choices: Choice[]): Option[] => choices.map((c) => ({ id: c.ledgerAccountId, label: c.label }));
const pickChoice = <T extends Choice>(choices: T[], id: string | undefined) => choices.find((c) => c.ledgerAccountId === id) ?? choices[0];

function amount(values: Values, name = 'amount'): bigint {
  const atoms = parseAmountToAtoms(values[name] ?? '');
  if (atoms === undefined || atoms <= 0n) throw new Error('Give a positive amount');
  return atoms;
}

function date(values: Values): string {
  const value = values.date ?? '';
  const real = /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
  if (!real) throw new Error('Give a real date as YYYY-MM-DD');
  return value;
}

const common = (values: Values) => ({ date: date(values), description: values.description });

const DATE: Field = { name: 'date', label: 'Date', kind: 'date' };
const DESCRIPTION: Field = { name: 'description', label: 'Description', kind: 'text', placeholder: '(optional)' };

/** A select of cash accounts, only when there is more than one to choose from. */
const cashField = (name: string, label: string, choices: Choice[]): Field[] =>
  choices.length > 1 ? [{ name, label, kind: 'select', options: accountOptions(choices) }] : [];

/** Loads the catalog, keeps the values and one idempotency key per form, and records. */
function MovementForm({ title, onDone, onValues, initial = {}, fields, build }: {
  title: string;
  onDone: Done;
  /** Told about every change, for forms that load data from what was chosen. */
  onValues?: (values: Values) => void;
  initial?: Values;
  fields: (catalog: Catalog, values: Values) => Field[];
  build: (catalog: Catalog, values: Values) => PostTransactionInput;
}) {
  const catalog = useApi(() => loadCatalog(), []);
  const [values, setValues] = useState<Values>({ date: today(), ...initial });
  // One key per form: retrying a failed save can never record the movement twice.
  const [key] = useState(() => `cli:${randomUUID()}`);
  if (catalog.error) return <Text color="red">{`Error: ${catalog.error}`}</Text>;
  if (!catalog.data) return <Text dimColor>Loading…</Text>;
  const data = catalog.data;
  return (
    <Form
      title={title}
      fields={fields(data, values)}
      values={values}
      onChange={(next) => { setValues(next); onValues?.(next); }}
      onDone={onDone}
      onSubmit={async () => {
        const request = { ...build(data, values), idempotencyKey: key };
        const result = await record(request);
        const amountAtoms = request.entries.filter((e) => BigInt(e.amountAtoms) > 0n).reduce((sum, e) => sum + BigInt(e.amountAtoms), 0n);
        return `${result.created ? 'Recorded' : 'Already recorded'}: ${request.description}, ${formatAtoms(amountAtoms)}`;
      }}
    />
  );
}

export function ExpenseForm({ onDone }: { onDone: Done }) {
  return (
    <MovementForm
      title="RECORD AN EXPENSE"
      onDone={onDone}
      fields={(catalog, values) => [
        { name: 'amount', label: 'Amount', kind: 'amount' },
        { name: 'account', label: 'Paid with', kind: 'select', options: accountOptions(paymentSources(catalog)) },
        { name: 'category', label: 'Category', kind: 'select', options: [...categoryOptions(catalog), { id: NONE, label: '— none (all owed) —' }] },
        { name: 'owedBy', label: 'Owed by', kind: 'select', options: [{ id: NONE, label: '— nobody —' }, ...accountOptions(receivables(catalog))] },
        ...(values.owedBy ? [{ name: 'owed', label: 'Owed amount', kind: 'amount', placeholder: '(all of it)' } as Field] : []),
        DESCRIPTION,
        DATE,
      ]}
      build={(catalog, values) => {
        const total = amount(values);
        const receivable = values.owedBy ? pickChoice(receivables(catalog), values.owedBy) : undefined;
        const category = selected(categoryOptions(catalog), values.category);
        return expense(catalog, {
          ...common(values),
          amountAtoms: total,
          source: pickChoice(paymentSources(catalog), values.account)!,
          categoryId: values.category === NONE ? undefined : category?.id,
          owed: receivable ? { receivable, amountAtoms: values.owed ? amount(values, 'owed') : total } : undefined,
        });
      }}
    />
  );
}

export function IncomeForm({ onDone }: { onDone: Done }) {
  return (
    <MovementForm
      title="RECORD INCOME"
      onDone={onDone}
      fields={(catalog) => [
        { name: 'amount', label: 'Amount', kind: 'amount' },
        ...cashField('to', 'Into', cashAccounts(catalog)),
        { name: 'source', label: 'Source', kind: 'select', options: accountOptions(incomeChoices(catalog)) },
        DESCRIPTION,
        DATE,
      ]}
      build={(catalog, values) => income({
        ...common(values), amountAtoms: amount(values), to: pickChoice(cashAccounts(catalog), values.to)!, from: pickChoice(incomeChoices(catalog), values.source)!,
      })}
    />
  );
}

export function PaymentForm({ onDone }: { onDone: Done }) {
  const catalog = useApi(() => loadCatalog(), []);
  const [card, setCard] = useState<string>();
  const chosen = catalog.data ? pickChoice(cards(catalog.data), card) : undefined;
  const cycles = useApi(() => (chosen ? api.cardCycles(chosen.financialAccountId) : Promise.resolve([])), [chosen?.financialAccountId]);
  const statements = (cycles.data ?? []).toReversed();
  return (
    <MovementForm
      title="PAY A CARD"
      onDone={onDone}
      onValues={(values) => setCard(values.card)}
      fields={(data, values) => {
        const suggested = cycleToPay(cycles.data ?? [], values.date ?? today());
        const statementOptions = statements.map((c) => ({ id: c.id, label: `closes ${c.closes_on} · ${formatAtoms(c.pending_atoms)} pending` }));
        return [
          { name: 'card', label: 'Card', kind: 'select', options: accountOptions(cards(data)) },
          { name: 'cycle', label: 'Statement', kind: 'select', options: suggested ? [statementOptions.find((o) => o.id === suggested.id)!, ...statementOptions.filter((o) => o.id !== suggested.id)] : statementOptions },
          { name: 'amount', label: 'Amount', kind: 'amount', placeholder: suggested ? `(pending: ${formatAtoms(suggested.pending_atoms)})` : '' },
          ...cashField('from', 'From', cashAccounts(data)),
          DESCRIPTION,
          DATE,
        ];
      }}
      build={(data, values) => {
        const suggested = cycleToPay(cycles.data ?? [], values.date ?? today());
        const cycle = statements.find((c) => c.id === values.cycle) ?? suggested;
        if (!cycle) throw new Error('This card has no statement to pay yet');
        return cardPayment({
          ...common(values),
          amountAtoms: values.amount ? amount(values) : BigInt(cycle.pending_atoms),
          card: pickChoice(cards(data), values.card)!,
          cycleId: cycle.id,
          from: pickChoice(cashAccounts(data), values.from)!,
        });
      }}
    />
  );
}

export function EnvelopeForm({ onDone }: { onDone: Done }) {
  const own = (catalog: Catalog, values: Values) => envelopes(catalog, pickChoice(cashAccounts(catalog), values.account)?.financialAccountId);
  return (
    <MovementForm
      title="MOVE BETWEEN ENVELOPES"
      onDone={onDone}
      fields={(catalog, values) => {
        const choices = own(catalog, values);
        return [
          ...cashField('account', 'Account', cashAccounts(catalog)),
          { name: 'from', label: 'From', kind: 'select', options: accountOptions(choices) },
          { name: 'to', label: 'To', kind: 'select', options: accountOptions([...choices.slice(1), ...choices.slice(0, 1)]) },
          { name: 'amount', label: 'Amount', kind: 'amount' },
          DESCRIPTION,
          DATE,
        ];
      }}
      build={(catalog, values) => {
        const choices = own(catalog, values);
        return envelopeMove({
          ...common(values),
          amountAtoms: amount(values),
          from: pickChoice(choices, values.from)!,
          to: pickChoice([...choices.slice(1), ...choices.slice(0, 1)], values.to)!,
        });
      }}
    />
  );
}

export function ReimbursementForm({ onDone }: { onDone: Done }) {
  return (
    <MovementForm
      title="SOMEONE PAYS YOU BACK"
      onDone={onDone}
      fields={(catalog) => [
        { name: 'from', label: 'From', kind: 'select', options: accountOptions(receivables(catalog)) },
        { name: 'amount', label: 'Amount', kind: 'amount' },
        ...cashField('to', 'Into', cashAccounts(catalog)),
        DESCRIPTION,
        DATE,
      ]}
      build={(catalog, values) => reimbursement({
        ...common(values),
        amountAtoms: amount(values),
        from: pickChoice(receivables(catalog), values.from)!,
        to: pickChoice(cashAccounts(catalog), values.to)!,
      })}
    />
  );
}

export function RefundForm({ onDone }: { onDone: Done }) {
  return (
    <MovementForm
      title="RECORD A REFUND"
      onDone={onDone}
      fields={(catalog) => [
        { name: 'account', label: 'Back to', kind: 'select', options: accountOptions(paymentSources(catalog)) },
        { name: 'category', label: 'Category', kind: 'select', options: categoryOptions(catalog) },
        { name: 'amount', label: 'Amount', kind: 'amount' },
        DESCRIPTION,
        DATE,
      ]}
      build={(catalog, values) => refund(catalog, {
        ...common(values),
        amountAtoms: amount(values),
        to: pickChoice(paymentSources(catalog), values.account)!,
        categoryId: selected(categoryOptions(catalog), values.category)!.id,
      })}
    />
  );
}
