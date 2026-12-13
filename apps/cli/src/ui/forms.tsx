import { randomUUID } from 'node:crypto';
import { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import type { PostTransactionInput } from '@monedero/contract';
import { api, type TransactionDetail } from '../api.ts';
import { addDays, isRealDate, today } from '../dates.ts';
import { formatAtoms, parseAmountToAtoms } from '../money.ts';
import {
  type Catalog, type Choice, CANCEL_MODES, parseShare, people, settleUp, shareOf, cancellablePlans, cancellationPreview, purchaseCancellation, adjustment, cardPayment, cards, cashAccounts, chargesToConfirm, confirmation, corrected, cycleToPay, fixedCharge, msiPurchase, openFixedCharges,
  scheduleAccounts, suggestFixedCharge, envelopeMove, envelopes, expense,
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
  if (!isRealDate(value)) throw new Error('Give a real date as YYYY-MM-DD');
  return value;
}

const common = (values: Values) => ({ date: date(values), description: values.description });

/** What someone owes of an expense: all of it, an amount, or a share such as 1/2. */
function owedOf(values: Values, total: bigint): bigint {
  const owed = values.owed?.trim();
  if (!owed) return total;
  return owed.includes('/') ? shareOf(total, parseShare(owed)) : amount(values, 'owed');
}

/** People to share with or owe, and nobody first. */
const peopleOptions = (catalog: Catalog): Option[] => [{ id: NONE, label: '— nobody —' }, ...people(catalog).map((p) => ({ id: p.partyId, label: p.label }))];

const DATE: Field = { name: 'date', label: 'Date', kind: 'date' };
/** A plan only simulated in a scenario, created if new (see monedero scenario). */
const SCENARIO: Field = { name: 'scenario', label: 'Simulate in', kind: 'text', placeholder: '(empty: real) scenario name' };
const scenarioOf = async (values: Values) => (values.scenario?.trim() ? (await api.createScenario({ name: values.scenario.trim() })).scenarioId : undefined);
const simulatedNote = (values: Values) => (values.scenario?.trim() ? ` (simulated in ${values.scenario.trim()})` : '');
const DESCRIPTION: Field = { name: 'description', label: 'Description', kind: 'text', placeholder: '(optional)' };

/** A select of cash accounts, only when there is more than one to choose from. */
const cashField = (name: string, label: string, choices: Choice[]): Field[] =>
  choices.length > 1 ? [{ name, label, kind: 'select', options: accountOptions(choices) }] : [];

/** Loads the catalog, keeps the values and one idempotency key per form, and records. */
function MovementForm({ title, onDone, onValues, initial = {}, skipWhenEmpty = false, fields, build }: {
  title: string;
  onDone: Done;
  /** In a guided flow: saving with no amount skips the step. */
  skipWhenEmpty?: boolean;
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
        if (skipWhenEmpty && !values.amount?.trim()) return 'Skipped';
        const request = { ...build(data, values), idempotencyKey: key };
        const result = await record(request);
        const amountAtoms = request.entries.filter((e) => BigInt(e.amountAtoms) > 0n).reduce((sum, e) => sum + BigInt(e.amountAtoms), 0n);
        return `${result.created ? 'Recorded' : 'Already recorded'}: ${request.description}, ${formatAtoms(amountAtoms)}`;
      }}
    />
  );
}

export function ExpenseForm({ onDone }: { onDone: Done }) {
  // Fixed charges waiting to be paid by hand, to suggest the one this expense pays.
  const occurrences = useApi(async () => {
    await api.syncSchedules(addDays(today(), 31));
    return api.occurrences({ state: 'SCHEDULED' });
  }, []);
  const paysOptions = (values: Values): Option[] => {
    const date = values.date ?? today();
    const open = openFixedCharges(occurrences.data ?? [], date, 45);
    const amountAtoms = parseAmountToAtoms(values.amount ?? '') ?? 0n;
    const suggestion = suggestFixedCharge(open, { date, amountAtoms, description: values.description });
    const label = (o: (typeof open)[number]) => `${o.concept} · due ${o.due_on} · ${formatAtoms(o.expected_atoms)}${o === suggestion ? '  (suggested)' : ''}`;
    // The suggestion comes first, so it is chosen until the person picks otherwise.
    return [
      ...(suggestion ? [{ id: suggestion.id, label: label(suggestion) }] : []),
      { id: NONE, label: '— no fixed charge —' },
      ...open.filter((o) => o !== suggestion).map((o) => ({ id: o.id, label: label(o) })),
    ];
  };
  return (
    <MovementForm
      title="RECORD AN EXPENSE"
      onDone={onDone}
      fields={(catalog, values) => [
        { name: 'amount', label: 'Amount', kind: 'amount' },
        { name: 'account', label: 'Paid with', kind: 'select', options: accountOptions(paymentSources(catalog)) },
        { name: 'category', label: 'Category', kind: 'select', options: [...categoryOptions(catalog), { id: NONE, label: '— none (all owed) —' }] },
        { name: 'owedBy', label: 'Owed by', kind: 'select', options: [{ id: NONE, label: '— nobody —' }, ...accountOptions(receivables(catalog))] },
        ...(values.owedBy ? [{ name: 'owed', label: 'Owed', kind: 'text', placeholder: '(all of it) an amount, or a share like 1/2' } satisfies Field] : []),
        DESCRIPTION,
        DATE,
        ...(paysOptions(values).length > 1 ? [{ name: 'pays', label: 'Pays', kind: 'select', options: paysOptions(values) } as Field] : []),
      ]}
      build={(catalog, values) => {
        const total = amount(values);
        const pays = selected(paysOptions(values), values.pays);
        const receivable = values.owedBy ? pickChoice(receivables(catalog), values.owedBy) : undefined;
        const category = selected(categoryOptions(catalog), values.category);
        return expense(catalog, {
          ...common(values),
          amountAtoms: total,
          source: pickChoice(paymentSources(catalog), values.account)!,
          categoryId: values.category === NONE ? undefined : category?.id,
          owed: receivable ? { receivable, amountAtoms: owedOf(values, total) } : undefined,
          paysOccurrenceId: pays?.id || undefined,
        });
      }}
    />
  );
}

/** Props of a movement form inside a guided flow. */
interface StepProps { onDone: Done; initial?: Values; skipWhenEmpty?: boolean; title?: string }

export function IncomeForm({ onDone, initial, skipWhenEmpty, title = 'RECORD INCOME' }: StepProps) {
  return (
    <MovementForm
      title={title}
      onDone={onDone}
      {...(initial ? { initial } : {})}
      skipWhenEmpty={skipWhenEmpty ?? false}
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
        // The amount left empty pays what the chosen statement has pending.
        const toPay = statements.find((c) => c.id === values.cycle) ?? suggested;
        return [
          { name: 'card', label: 'Card', kind: 'select', options: accountOptions(cards(data)) },
          { name: 'cycle', label: 'Statement', kind: 'select', options: suggested ? [statementOptions.find((o) => o.id === suggested.id)!, ...statementOptions.filter((o) => o.id !== suggested.id)] : statementOptions },
          { name: 'amount', label: 'Amount', kind: 'amount', placeholder: toPay ? `(pending: ${formatAtoms(toPay.pending_atoms)})` : '' },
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

export function EnvelopeForm({ onDone, initial, skipWhenEmpty, title = 'MOVE BETWEEN ENVELOPES' }: StepProps) {
  const own = (catalog: Catalog, values: Values) => envelopes(catalog, pickChoice(cashAccounts(catalog), values.account)?.financialAccountId);
  return (
    <MovementForm
      title={title}
      onDone={onDone}
      {...(initial ? { initial } : {})}
      skipWhenEmpty={skipWhenEmpty ?? false}
      fields={(catalog, values) => {
        const choices = own(catalog, values);
        return [
          { name: 'amount', label: 'Amount', kind: 'amount' },
          ...cashField('account', 'Account', cashAccounts(catalog)),
          { name: 'from', label: 'From', kind: 'select', options: accountOptions(choices) },
          { name: 'to', label: 'To', kind: 'select', options: accountOptions([...choices.slice(1), ...choices.slice(0, 1)]) },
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

/** A gain (e.g. the debit account's yield) or a loss that is not spending. */
export function AdjustmentForm({ onDone, initial, skipWhenEmpty, title = 'RECORD A GAIN OR AN ADJUSTMENT' }: StepProps) {
  return (
    <MovementForm
      title={title}
      onDone={onDone}
      {...(initial ? { initial } : {})}
      skipWhenEmpty={skipWhenEmpty ?? false}
      fields={(catalog) => [
        { name: 'amount', label: 'Amount', kind: 'amount' },
        { name: 'kind', label: 'Kind', kind: 'select', options: [{ id: 'gain', label: 'gain (e.g. yield)' }, { id: 'loss', label: 'loss or adjustment' }] },
        ...cashField('to', 'Account', cashAccounts(catalog)),
        DESCRIPTION,
        DATE,
      ]}
      build={(catalog, values) => adjustment(catalog, {
        ...common(values),
        gainAtoms: (values.kind ?? 'gain') === 'gain' ? amount(values) : -amount(values),
        to: pickChoice(cashAccounts(catalog), values.to)!,
      })}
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

// --- Editing a card and its cycles -------------------------------------------------------

const pesos = (atoms: string | null) => (atoms === null ? '' : String(Number(BigInt(atoms)) / 10_000));

/** The card's terms, prefilled; only what changed is sent. */
export function CardEditForm({ cardId, onDone }: { cardId: string; onDone: Done }) {
  const card = useApi(() => api.card(cardId), [cardId]);
  const [values, setValues] = useState<Values>();
  if (card.error) return <Text color="red">{`Error: ${card.error}`}</Text>;
  if (!card.data) return <Text dimColor>Loading…</Text>;
  const current = card.data;
  const shown = values ?? {
    name: current.stable_name, limit: pesos(current.credit_limit_atoms), closingDay: String(current.closing_day ?? ''),
    window: String(current.payment_window_days ?? ''), status: current.status,
  };
  const number = (text: string | undefined, what: string, range: { min: number; max: number }) => {
    const value = Number(text);
    if (!text || !/^\d+$/.test(text) || value < range.min || value > range.max) {
      throw new Error(`${what} must be a whole number${range.max < Infinity ? ` from ${range.min} to ${range.max}` : ''}`);
    }
    return value;
  };
  return (
    <Form
      title={`EDIT ${current.stable_name.toUpperCase()}`}
      fields={[
        { name: 'name', label: 'Name', kind: 'text' },
        { name: 'limit', label: 'Limit', kind: 'amount' },
        { name: 'closingDay', label: 'Closing day', kind: 'text', placeholder: '1-31, for new cycles' },
        { name: 'window', label: 'Days to pay', kind: 'text' },
        { name: 'status', label: 'Status', kind: 'select', options: [{ id: 'ACTIVE', label: 'active' }, { id: 'CLOSED', label: 'closed' }] },
      ]}
      values={shown}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        const limit = parseAmountToAtoms(shown.limit ?? '');
        if (limit === undefined || limit <= 0n) throw new Error('Give a positive limit');
        const closingDay = number(shown.closingDay, 'Closing day', { min: 1, max: 31 });
        const window = number(shown.window, 'Days to pay', { min: 0, max: Infinity });
        const changes = {
          ...(shown.name?.trim() && shown.name.trim() !== current.stable_name ? { name: shown.name.trim() } : {}),
          ...(String(limit) !== current.credit_limit_atoms ? { creditLimitAtoms: String(limit) } : {}),
          ...(closingDay !== current.closing_day ? { closingDay } : {}),
          ...(window !== current.payment_window_days ? { paymentWindowDays: window } : {}),
          ...(shown.status !== current.status ? { status: shown.status as 'ACTIVE' | 'CLOSED' } : {}),
        };
        if (Object.keys(changes).length === 0) return 'Nothing changed';
        const updated = await api.updateCard(cardId, changes);
        return `Updated ${updated.stable_name}`;
      }}
    />
  );
}

/** A cycle's dates, e.g. from the statement; choosing another cycle loads its dates. */
export function CycleEditForm({ financialAccountId, onDone }: { financialAccountId: string; onDone: Done }) {
  const cycles = useApi(() => api.cardCycles(financialAccountId), [financialAccountId]);
  const [values, setValues] = useState<Values>();
  if (cycles.error) return <Text color="red">{`Error: ${cycles.error}`}</Text>;
  if (!cycles.data) return <Text dimColor>Loading…</Text>;
  const newest = cycles.data.toReversed();
  if (newest.length === 0) return <Text dimColor>This card has no cycles yet</Text>;
  const datesOf = (id: string) => {
    const c = newest.find((cycle) => cycle.id === id) ?? newest[0]!;
    return { cycle: c.id, startsOn: c.starts_on, closesOn: c.closes_on, dueOn: c.due_on };
  };
  const shown = values ?? datesOf(newest[0]!.id);
  const realDate = (text: string | undefined, what: string) => {
    if (!text || !isRealDate(text)) throw new Error(`${what} must be a real YYYY-MM-DD date`);
    return text;
  };
  return (
    <Form
      title="EDIT A CYCLE"
      fields={[
        { name: 'cycle', label: 'Cycle', kind: 'select', options: newest.map((c) => ({ id: c.id, label: `closes ${c.closes_on}` })) },
        { name: 'startsOn', label: 'Starts', kind: 'date' },
        { name: 'closesOn', label: 'Closes', kind: 'date' },
        { name: 'dueOn', label: 'Due', kind: 'date' },
      ]}
      values={shown}
      // Choosing another cycle replaces the dates with its own.
      onChange={(next) => setValues(next.cycle !== shown.cycle ? datesOf(next.cycle!) : next)}
      onDone={onDone}
      onSubmit={async () => {
        const updated = await api.updateCycle(shown.cycle!, {
          startsOn: realDate(shown.startsOn, 'Starts'), closesOn: realDate(shown.closesOn, 'Closes'), dueOn: realDate(shown.dueOn, 'Due'),
        });
        const outside = updated.entries_outside > 0 ? ` (${updated.entries_outside} lines now fall outside it)` : '';
        return `Cycle now ${updated.starts_on} to ${updated.closes_on}, due ${updated.due_on}${outside}`;
      }}
    />
  );
}

// --- Correcting a transaction ----------------------------------------------------------

/**
 * The categories a line can take. Its own comes first when a person cannot pick
 * it (MSI, an imported adjustment) or it has none, so saving keeps it as it is.
 */
function lineCategoryOptions(catalog: Catalog, categoryId: string | null): Option[] {
  const categories = categoryOptions(catalog);
  if (categoryId === null) return [{ id: NONE, label: '— none —' }, ...categories];
  if (categories.some((c) => c.id === categoryId)) return categories;
  const own = catalog.categories.find((c) => c.id === categoryId);
  return [{ id: categoryId, label: own?.display_name ?? categoryId }, ...categories];
}

/** What describes a transaction: description, note, each category, and a payment's statement. */
export function EditTransactionForm({ detail, onDone }: { detail: TransactionDetail; onDone: Done }) {
  const catalog = useApi(() => loadCatalog(), []);
  const cardLine = detail.transaction_type === 'CARD_PAYMENT' ? detail.entries.find((e) => e.card_cycle_id) : undefined;
  const card = catalog.data?.accounts.find((a) => a.ledger_account_id === cardLine?.ledger_account_id);
  const cycles = useApi(() => (card ? api.cardCycles(card.id) : Promise.resolve([])), [card?.id]);
  const categorized = detail.entries.filter((e) => e.category_id || e.ledger_account_code.startsWith('expense:'));
  const initial: Values = {
    description: detail.description,
    note: detail.note ?? '',
    ...Object.fromEntries(categorized.map((e) => [`category${e.line_no}`, e.category_id ?? ''])),
    ...(cardLine ? { cycle: cardLine.card_cycle_id! } : {}),
  };
  const [values, setValues] = useState<Values>(initial);
  if (catalog.error) return <Text color="red">{`Error: ${catalog.error}`}</Text>;
  if (!catalog.data) return <Text dimColor>Loading…</Text>;
  const data = catalog.data;
  const options = (categoryId: string | null) => lineCategoryOptions(data, categoryId);
  return (
    <Form
      title="EDIT TRANSACTION"
      fields={[
        { name: 'description', label: 'Description', kind: 'text' },
        { name: 'note', label: 'Note', kind: 'text' },
        ...categorized.map((e): Field => ({ name: `category${e.line_no}`, label: categorized.length > 1 ? `Category ${e.line_no}` : 'Category', kind: 'select', options: options(e.category_id) })),
        ...(cardLine ? [{ name: 'cycle', label: 'Statement', kind: 'select', options: (cycles.data ?? []).toReversed().map((c) => ({ id: c.id, label: `closes ${c.closes_on}` })) } as Field] : []),
      ]}
      values={values}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        const lines = [
          ...categorized
            .map((e) => ({ lineNo: e.line_no, categoryId: selected(options(e.category_id), values[`category${e.line_no}`])?.id ?? NONE, before: e.category_id }))
            .filter((l) => l.categoryId !== NONE && l.categoryId !== l.before)
            .map(({ lineNo, categoryId }) => ({ lineNo, categoryId })),
          ...(cardLine && values.cycle && values.cycle !== cardLine.card_cycle_id ? [{ lineNo: cardLine.line_no, cardCycleId: values.cycle }] : []),
        ];
        const changes = {
          ...(values.description?.trim() && values.description.trim() !== detail.description ? { description: values.description.trim() } : {}),
          ...((values.note ?? '') !== (detail.note ?? '') ? { note: values.note || null } : {}),
          lines,
        };
        if (!('description' in changes) && !('note' in changes) && lines.length === 0) return 'Nothing changed';
        await api.editTransaction(detail.id, changes);
        return 'Edited';
      }}
    />
  );
}

/** Reverses the transaction and records it again with a new amount, date, or description. */
export function CorrectTransactionForm({ detail, onDone }: { detail: TransactionDetail; onDone: Done }) {
  const simple = detail.entries.length === 2;
  const positiveLine = detail.entries.find((e) => BigInt(e.amount_atoms) > 0n);
  const [values, setValues] = useState<Values>({
    amount: simple && positiveLine ? pesos(positiveLine.amount_atoms) : '', date: detail.effective_date, description: detail.description,
  });
  return (
    <Form
      title="CORRECT TRANSACTION (reversal + corrected version)"
      fields={[
        ...(simple ? [{ name: 'amount', label: 'Amount', kind: 'amount' } as Field] : []),
        { name: 'date', label: 'Date', kind: 'date' },
        { name: 'description', label: 'Description', kind: 'text' },
      ]}
      values={values}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        const newAmount = simple ? amount(values) : undefined;
        const newDate = date(values);
        const change = {
          amountAtoms: newAmount !== undefined && String(newAmount) !== positiveLine?.amount_atoms ? newAmount : undefined,
          date: newDate !== detail.effective_date ? newDate : undefined,
          description: values.description?.trim() && values.description.trim() !== detail.description ? values.description : undefined,
        };
        // Correcting reverses the original: nothing to do when nothing changed.
        if (Object.values(change).every((value) => value === undefined)) return 'Nothing changed';
        const request = corrected(detail, change);
        const result = await api.correctTransaction(detail.id, { transaction: request });
        return `Corrected: reversed it and recorded ${result.transactionId.slice(-8)}`;
      }}
    />
  );
}

// --- MSI and fixed charges --------------------------------------------------------------

function useScheduleForm() {
  const catalog = useApi(() => loadCatalog(), []);
  const [values, setValues] = useState<Values>({ date: today() });
  const [key] = useState(() => `cli:${randomUUID()}`);
  return { catalog, values, setValues, key };
}

export function MsiForm({ onDone }: { onDone: Done }) {
  const { catalog, values, setValues, key } = useScheduleForm();
  if (catalog.error) return <Text color="red">{`Error: ${catalog.error}`}</Text>;
  if (!catalog.data) return <Text dimColor>Loading…</Text>;
  const data = catalog.data;
  return (
    <Form
      title="BUY ON INTEREST-FREE INSTALLMENTS (MSI)"
      fields={[
        { name: 'card', label: 'Card', kind: 'select', options: accountOptions(cards(data)) },
        { name: 'concept', label: 'Concept', kind: 'text' },
        { name: 'total', label: 'Total', kind: 'amount' },
        { name: 'installments', label: 'Installments', kind: 'text', placeholder: 'e.g. 12' },
        DATE,
        { name: 'shared', label: 'Shared with', kind: 'select', options: peopleOptions(data) },
        ...(values.shared ? [{ name: 'share', label: 'Their share', kind: 'text', placeholder: '1/2' } satisfies Field] : []),
        SCENARIO,
      ]}
      values={values}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        if (!values.concept?.trim()) throw new Error('Give a concept');
        const request = msiPurchase({
          card: pickChoice(cards(data), values.card)!, concept: values.concept.trim(), totalAtoms: amount(values, 'total'),
          installments: Number(values.installments), date: date(values), key, scenarioId: await scenarioOf(values),
          sharedWith: values.shared ? { partyId: values.shared, ...parseShare(values.share || '1/2') } : undefined,
        });
        const created = await api.createSchedule(request);
        const charged = values.scenario?.trim() ? simulatedNote(values) : ' (charged by "Charge what is due")';
        return `${created.created ? 'Created' : 'Already created'}: ${request.concept}, ${created.occurrences.length} installments${charged}`;
      }}
    />
  );
}

export function FixedChargeForm({ onDone }: { onDone: Done }) {
  const { catalog, values, setValues, key } = useScheduleForm();
  if (catalog.error) return <Text color="red">{`Error: ${catalog.error}`}</Text>;
  if (!catalog.data) return <Text dimColor>Loading…</Text>;
  const data = catalog.data;
  const people = [{ id: NONE, label: '— nobody —' }, ...data.parties.filter((p) => p.kind !== 'SELF' && p.kind !== 'INSTITUTION' && p.kind !== 'MERCHANT').map((p) => ({ id: p.id, label: p.display_name }))];
  return (
    <Form
      title="ADD A FIXED CHARGE"
      fields={[
        { name: 'concept', label: 'Concept', kind: 'text' },
        { name: 'amount', label: 'Monthly amount', kind: 'amount' },
        { name: 'account', label: 'Charged to', kind: 'select', options: accountOptions(scheduleAccounts(data)) },
        { name: 'day', label: 'Day of month', kind: 'text', placeholder: '1-31 (optional)' },
        { name: 'autoPay', label: 'Charged', kind: 'select', options: [{ id: 'yes', label: 'automatically' }, { id: 'no', label: 'by hand (I pay it with any account)' }] },
        { name: 'owedTo', label: 'Owed to', kind: 'select', options: peopleOptions(data) },
        ...(values.owedTo ? [] : [{ name: 'shared', label: 'Shared with', kind: 'select', options: people } satisfies Field]),
        ...(values.shared && !values.owedTo ? [{ name: 'share', label: 'Their share', kind: 'text', placeholder: '1/2' } satisfies Field] : []),
        SCENARIO,
      ]}
      values={values}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        if (!values.concept?.trim()) throw new Error('Give a concept');
        const [numerator, denominator] = (values.share || '1/2').split('/').map(Number);
        const request = fixedCharge({
          account: pickChoice(scheduleAccounts(data), values.account)!,
          concept: values.concept.trim(),
          amountAtoms: amount(values),
          day: values.day ? Number(values.day) : undefined,
          autoPay: (values.autoPay ?? 'yes') === 'yes',
          sharedWith: values.shared && !values.owedTo ? { partyId: values.shared, numerator: numerator ?? 1, denominator: denominator ?? 2 } : undefined,
          owedTo: values.owedTo || undefined,
          startsOn: addDays(today(), 1),
          key,
          scenarioId: await scenarioOf(values),
        });
        const created = await api.createSchedule(request);
        return `${created.created ? 'Created' : 'Already created'}: ${request.concept}${simulatedNote(values)}`;
      }}
    />
  );
}

export function ChargeDueForm({ onDone }: { onDone: Done }) {
  const [values, setValues] = useState<Values>({ date: today() });
  return (
    <Form
      title="CHARGE THE MSI INSTALLMENTS DUE"
      fields={[{ name: 'date', label: 'Up to', kind: 'date' }]}
      values={values}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        const result = await api.chargeDue(date(values));
        const charged = result.charged.filter((c) => c.created);
        const total = charged.reduce((sum, c) => sum + BigInt(c.amount_atoms), 0n);
        const toConfirm = result.waiting.filter((o) => o.auto_pay === true).length;
        const waiting = toConfirm > 0 ? `; ${toConfirm} automatic fixed charges to confirm` : '';
        return `Charged ${charged.length} (${formatAtoms(total)}) up to ${result.until}${waiting}`;
      }}
    />
  );
}

/** Records an automatic fixed charge as the bank charged it; empty fields keep what was expected. */
export function ConfirmChargeForm({ onDone }: { onDone: Done }) {
  const catalog = useApi(() => loadCatalog(), []);
  const occurrences = useApi(() => api.occurrences({ state: 'SCHEDULED' }), []);
  const [values, setValues] = useState<Values>({});
  const pending = chargesToConfirm(occurrences.data ?? []);
  const options = pending.map((o) => ({ id: o.id, label: `${o.concept} · due ${o.due_on} · ${formatAtoms(o.expected_atoms)} · ${o.account}` }));
  const chosen = pending.find((o) => o.id === selected(options, values.occurrence)?.id);
  // The card or account it is expected on comes first, so leaving it chosen keeps it.
  const accounts = catalog.data ? scheduleAccounts(catalog.data).toSorted((a, b) =>
    Number(b.financialAccountId === chosen?.account_id) - Number(a.financialAccountId === chosen?.account_id)) : [];

  const nothingPending = occurrences.data !== undefined && pending.length === 0;
  useEffect(() => { if (nothingPending) onDone('No automatic fixed charges to confirm'); }, [nothingPending, onDone]);

  if (catalog.error ?? occurrences.error) return <Text color="red">{`Error: ${catalog.error ?? occurrences.error}`}</Text>;
  if (!catalog.data || !chosen) return <Text dimColor>Loading…</Text>;
  return (
    <Form
      title="CONFIRM AN AUTOMATIC CHARGE (empty keeps what was expected)"
      fields={[
        { name: 'occurrence', label: 'Fixed charge', kind: 'select', options },
        { name: 'account', label: 'Charged to', kind: 'select', options: accountOptions(accounts) },
        { name: 'date', label: 'Date', kind: 'date', placeholder: `(due ${chosen.due_on})` },
        { name: 'amount', label: 'Amount', kind: 'amount', placeholder: `(expected ${formatAtoms(chosen.expected_atoms)})` },
      ]}
      values={values}
      onChange={setValues}
      onDone={onDone}
      onSubmit={async () => {
        const account = accounts.find((a) => a.ledgerAccountId === values.account) ?? accounts[0];
        const request = confirmation(chosen, {
          date: values.date ? date(values) : undefined,
          financialAccountId: account?.financialAccountId,
          amountAtoms: values.amount ? amount(values) : undefined,
        });
        const result = await api.confirmOccurrence(chosen.id, request);
        return `${result.created ? 'Confirmed' : 'Already confirmed'} ${chosen.concept} due ${chosen.due_on}`;
      }}
    />
  );
}

/** The bank cancelled an MSI purchase; a preview says what will be recorded before saving. */
export function CancelPurchaseForm({ onDone }: { onDone: Done }) {
  const schedules = useApi(() => api.schedules(), []);
  const [values, setValues] = useState<Values>({ date: today() });
  const plans = cancellablePlans(schedules.data ?? []);
  const planOptions = plans.map((s) => ({ id: s.id, label: `${s.concept} · ${s.account} · ${s.fulfilled}/${s.fulfilled + s.pending} paid` }));
  const plan = plans.find((s) => s.id === selected(planOptions, values.plan)?.id);
  const modeOptions = CANCEL_MODES.map((m) => ({ id: m.mode, label: m.label }));
  const mode = CANCEL_MODES.find((m) => m.mode === selected(modeOptions, values.mode)?.id)?.mode ?? 'KEEP_INSTALLMENTS';
  const nothingToCancel = schedules.data !== undefined && plans.length === 0;
  useEffect(() => { if (nothingToCancel) onDone('No MSI purchases to cancel'); }, [nothingToCancel, onDone]);

  if (schedules.error) return <Text color="red">{`Error: ${schedules.error}`}</Text>;
  if (!plan) return <Text dimColor>Loading…</Text>;
  const request = () => purchaseCancellation({
    mode,
    date: date(values),
    refundAtoms: values.refund ? amount(values, 'refund') : undefined,
    settleAtoms: values.settle ? amount(values, 'settle') : undefined,
  });
  const preview = (() => {
    try { return cancellationPreview(plan, request()); } catch (error) { return [error instanceof Error ? error.message : String(error)]; }
  })();
  return (
    <Box flexDirection="column">
      <Form
        title="CANCEL AN MSI PURCHASE (what was already charged stays)"
        fields={[
          { name: 'plan', label: 'Purchase', kind: 'select', options: planOptions },
          { name: 'mode', label: 'The bank', kind: 'select', options: modeOptions },
          DATE,
          ...(mode === 'UNTRACK' ? [] : [{ name: 'refund', label: 'Refund', kind: 'amount', placeholder: `(total ${formatAtoms(plan.total_amount_atoms ?? '0')})` } satisfies Field]),
          ...(mode === 'SETTLE' ? [{ name: 'settle', label: 'Charged at once', kind: 'amount', placeholder: `(left ${formatAtoms(plan.pending_atoms)})` } satisfies Field] : []),
        ]}
        values={values}
        onChange={setValues}
        onDone={onDone}
        onSubmit={async () => {
          const result = await api.cancelPurchase(plan.id, request());
          return `${plan.concept}: ${result.created ? 'cancelled' : 'already cancelled'} (${result.status.toLowerCase()})`;
        }}
      />
      <Box flexDirection="column" marginTop={1}>
        {preview.map((line) => <Text key={line} color="yellow">{`  ${line}`}</Text>)}
      </Box>
    </Box>
  );
}

/** Settling up with someone, by their balance: what you owe them, or what they owed you. */
export function SettleForm({ onDone }: { onDone: Done }) {
  const balances = useApi(() => api.balances(), []);
  const balanceOf = (catalog: Catalog, values: Values) => {
    const person = pickChoice(people(catalog), values.person);
    return BigInt(balances.data?.find((b) => b.id === person?.ledgerAccountId)?.balance_atoms ?? '0');
  };
  return (
    <MovementForm
      title="SETTLE UP WITH SOMEONE"
      onDone={onDone}
      fields={(catalog, values) => {
        const balance = balanceOf(catalog, values);
        const owes = balance === 0n ? 'even' : balance < 0n ? `you owe ${formatAtoms(-balance)}` : `they owe you ${formatAtoms(balance)}`;
        return [
          { name: 'person', label: 'With', kind: 'select', options: accountOptions(people(catalog)) },
          { name: 'amount', label: 'Amount', kind: 'amount', placeholder: `(${owes}: all of it)` },
          ...cashField('account', 'Through', cashAccounts(catalog)),
          DESCRIPTION,
          DATE,
        ];
      }}
      build={(catalog, values) => settleUp({
        ...common(values),
        person: pickChoice(people(catalog), values.person)!,
        cash: pickChoice(cashAccounts(catalog), values.account)!,
        balanceAtoms: balanceOf(catalog, values),
        amountAtoms: values.amount ? amount(values) : undefined,
      })}
    />
  );
}
