import { api } from '../api.ts';
import { dateOption, parse, positiveIntOption, required, UsageError } from '../cli.ts';
import { addDays, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { cards, fixedCharge, loadCatalog, msiPurchase, scheduleAccounts } from '../movements.ts';
import { emit } from '../output.ts';
import { amountOption, choose, subcommand } from './movement.ts';

const msiUsage = `Usage: monedero msi add --card NAME --concept TEXT --total AMOUNT --installments N
                        [--date YYYY-MM-DD] [--key KEY] [--json]

A purchase on interest-free installments. The first installment is charged on the
purchase date, the rest on the first day of each following card cycle, when
\`monedero schedules charge\` runs.`;

export const msi = subcommand('add', msiUsage, async (args, output) => {
  const { values } = parse(args, {
    card: { type: 'string' }, concept: { type: 'string' }, total: { type: 'string' }, installments: { type: 'string' },
    date: { type: 'string' }, key: { type: 'string' },
  }, msiUsage);
  const card = choose(cards(await loadCatalog()), required(values.card, '--card', msiUsage), 'card');
  const request = msiPurchase({
    card,
    concept: required(values.concept, '--concept', msiUsage),
    totalAtoms: amountOption(values.total, msiUsage),
    installments: required(positiveIntOption(values.installments, '--installments'), '--installments', msiUsage),
    date: dateOption(values.date, '--date') ?? today(),
    key: values.key,
  });
  const created = await api.createSchedule(request);
  const due = (await api.occurrences()).filter((o) => o.schedule_id === created.scheduleId);
  emit({ ...created, installments: due }, output, (r) => [
    '',
    `  ${r.created ? 'Created' : 'Already created'}: ${request.concept} on ${card.label}, ${formatAtoms(BigInt(request.installment!.totalAtoms))} in ${due.length} installments`,
    ...due.map((o) => `    ${String(o.sequence_no).padStart(2)}. ${o.due_on}  ${formatAtoms(o.expected_atoms)}`),
    '',
  ].join('\n'));
});

const fixedUsage = `Usage: monedero fixed add --account NAME --concept TEXT --amount AMOUNT [--day N] [--auto-pay]
                          [--shared-with NAME [--share 1/2]] [--from YYYY-MM-DD] [--key KEY] [--json]

A monthly fixed charge. With --auto-pay the bank charges it to the account by
itself: confirm it once it did (schedules confirm NAME). Without it, it waits for
you to pay it with any account (expense add --pays NAME).
  --shared-with   someone who pays part of it (default share: 1/2)
  --from          first month it applies (default: tomorrow)`;

export const fixed = subcommand('add', fixedUsage, async (args, output) => {
  const { values } = parse(args, {
    account: { type: 'string' }, concept: { type: 'string' }, amount: { type: 'string' }, day: { type: 'string' },
    'auto-pay': { type: 'boolean' }, 'shared-with': { type: 'string' }, share: { type: 'string' }, from: { type: 'string' }, key: { type: 'string' },
  }, fixedUsage);
  const catalog = await loadCatalog();
  const account = choose(scheduleAccounts(catalog), required(values.account, '--account', fixedUsage), 'account');
  const party = values['shared-with']
    ? choose(catalog.parties.map((p) => ({ ...p, names: [p.display_name] })), values['shared-with'], 'person')
    : undefined;
  const [numerator, denominator] = (values.share ?? '1/2').split('/').map(Number);
  if (party && !(numerator && denominator)) throw new UsageError(`--share must be a fraction like 1/2, got "${values.share}"`);
  const request = fixedCharge({
    account,
    concept: required(values.concept, '--concept', fixedUsage),
    amountAtoms: amountOption(values.amount, fixedUsage),
    day: positiveIntOption(values.day, '--day'),
    autoPay: values['auto-pay'] ?? false,
    sharedWith: party ? { partyId: party.id, numerator: numerator!, denominator: denominator! } : undefined,
    startsOn: dateOption(values.from, '--from') ?? addDays(today(), 1),
    key: values.key,
  });
  const created = await api.createSchedule(request);
  emit(created, output, (r) => `\n  ${r.created ? 'Created' : 'Already created'}: ${request.concept}, ${formatAtoms(BigInt(request.recurring!.expectedAtoms))} a month on ${account.label}${request.recurring!.autoPay ? ' (charged by the bank; confirm it)' : ' (paid by hand)'}\n`);
});
