import { api, type Card } from '../api.ts';
import { type Command, parse, positiveIntOption, required, UsageError } from '../cli.ts';
import { formatAtoms } from '../money.ts';
import { cards as cardChoices, loadCatalog } from '../movements.ts';
import { emit } from '../output.ts';
import { renderTable } from '../ui/table.tsx';
import { amountOption, choose } from './movement.ts';

const usage = `Usage:
  monedero cards [--json]
      Every card with its limit, closing day, payment window, status, and aliases.
  monedero cards edit <card> [--name NAME] [--limit AMOUNT] [--closing-day N] [--payment-window DAYS]
                             [--close | --reopen] [--add-alias NAME] [--remove-alias NAME] [--json]
      Changes a card. Closing day and payment window only shape the cycles created
      from now on. Aliases are the card's names in the workbook; the importer finds
      the card by them, so renaming a card does not break imports.`;

export async function cardsReport(): Promise<{ cards: Card[] }> {
  const catalog = await loadCatalog();
  return { cards: await Promise.all(cardChoices(catalog).map((c) => api.card(c.financialAccountId))) };
}

export const renderCards = ({ cards }: { cards: Card[] }) => renderTable({
  title: 'CARDS',
  rows: cards,
  columns: [
    { header: 'Card', width: 20, value: (c) => c.stable_name },
    { header: 'Limit', width: 14, align: 'right', value: (c) => (c.credit_limit_atoms ? formatAtoms(c.credit_limit_atoms) : '—') },
    { header: 'Closes', width: 7, align: 'right', value: (c) => (c.closing_day ? `day ${c.closing_day}` : '—') },
    { header: 'To pay', width: 8, align: 'right', value: (c) => (c.payment_window_days === null ? '—' : `${c.payment_window_days} days`) },
    { header: 'Status', width: 8, value: (c) => c.status.toLowerCase(), color: (c) => (c.status === 'ACTIVE' ? 'green' : 'gray') },
    { header: 'Aliases', width: 30, value: (c) => c.aliases.map((a) => a.alias).join(', ') },
  ],
});

async function edit(args: string[], output: { json: boolean }) {
  const { values, positionals } = parse(args, {
    name: { type: 'string' }, limit: { type: 'string' }, 'closing-day': { type: 'string' }, 'payment-window': { type: 'string' },
    close: { type: 'boolean' }, reopen: { type: 'boolean' },
    'add-alias': { type: 'string', multiple: true }, 'remove-alias': { type: 'string', multiple: true },
  }, usage);
  if (values.close && values.reopen) throw new UsageError('Give --close or --reopen, not both');
  const closingDay = positiveIntOption(values['closing-day'], '--closing-day');
  if (closingDay !== undefined && closingDay > 31) throw new UsageError('--closing-day must be between 1 and 31');
  const window = values['payment-window'];
  if (window !== undefined && !/^\d+$/.test(window)) throw new UsageError(`--payment-window must be a whole number of days, got "${window}"`);
  const aliases = (names: string[] | undefined) => (names ?? []).map((alias) => ({ alias, sourceSystem: 'WORKBOOK' }));

  // Found by name or by any of its aliases.
  const { cards: all } = await cardsReport();
  const card = choose(all.map((c) => ({ ...c, names: [c.stable_name, ...c.aliases.map((x) => x.alias)] })), required(positionals[0], 'the card', usage), 'card');
  const updated = await api.updateCard(card.id, {
    ...(values.name ? { name: values.name } : {}),
    ...(values.limit ? { creditLimitAtoms: String(amountOption(values.limit, usage)) } : {}),
    ...(closingDay !== undefined ? { closingDay } : {}),
    ...(window !== undefined ? { paymentWindowDays: Number(window) } : {}),
    ...(values.close ? { status: 'CLOSED' as const } : values.reopen ? { status: 'ACTIVE' as const } : {}),
    addAliases: aliases(values['add-alias']),
    removeAliases: aliases(values['remove-alias']),
  });
  emit(updated, output, (c) => renderCards({ cards: [c] }));
}

export const cards: Command = {
  usage,
  async run(args, output) {
    if (args[0] === 'edit') return edit(args.slice(1), output);
    parse(args, {}, usage);
    emit(await cardsReport(), output, renderCards);
  },
};
