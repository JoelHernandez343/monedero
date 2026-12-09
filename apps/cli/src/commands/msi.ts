import { api } from '../api.ts';
import { type Command, dateOption, parse, pick, positiveIntOption, required, UsageError } from '../cli.ts';
import { addDays, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { CANCEL_MODES, cancellablePlans, cancellationPreview, cards, cashAccounts, fixedCharge, loadCatalog, msiPurchase, parseShare, people, purchaseCancellation, scheduleAccounts } from '../movements.ts';
import { emit } from '../output.ts';
import { amountOption, choose, chooseOrOnly, subcommand } from './movement.ts';
import { scenarioId } from './scenario.tsx';

const msiUsage = `Usage: monedero msi add --card NAME --concept TEXT --total AMOUNT --installments N
                        [--date YYYY-MM-DD] [--shared-with NAME [--share 1/2]] [--scenario NAME]
                        [--key KEY] [--json]

A purchase on interest-free installments. The first installment is charged on the
purchase date, the rest on the first day of each following card cycle, when
\`monedero schedules charge\` runs. With --scenario it is only simulated (see
\`monedero scenario\`); a single installment simulates a one-time purchase. With
--shared-with, someone owes their share of each installment (default: half).`;

const add = subcommand('add', msiUsage, async (args, output) => {
  const { values } = parse(args, {
    card: { type: 'string' }, concept: { type: 'string' }, total: { type: 'string' }, installments: { type: 'string' },
    date: { type: 'string' }, key: { type: 'string' }, scenario: { type: 'string' }, 'shared-with': { type: 'string' }, share: { type: 'string' },
  }, msiUsage);
  const catalog = await loadCatalog();
  const card = choose(cards(catalog), required(values.card, '--card', msiUsage), 'card');
  if (values.share !== undefined && values['shared-with'] === undefined) throw new UsageError(`--share needs --shared-with\n\n${msiUsage}`);
  const sharedWith = values['shared-with'] === undefined ? undefined
    : { partyId: choose(people(catalog), values['shared-with'], 'person').partyId, ...parseShare(values.share ?? '1/2') };
  const request = msiPurchase({
    card,
    concept: required(values.concept, '--concept', msiUsage),
    totalAtoms: amountOption(values.total, msiUsage),
    installments: required(positiveIntOption(values.installments, '--installments'), '--installments', msiUsage),
    date: dateOption(values.date, '--date') ?? today(),
    key: values.key,
    scenarioId: values.scenario === undefined ? undefined : await scenarioId(values.scenario),
    sharedWith,
  });
  const created = await api.createSchedule(request);
  const due = (await api.occurrences()).filter((o) => o.schedule_id === created.scheduleId);
  emit({ ...created, installments: due }, output, (r) => [
    '',
    `  ${r.created ? 'Created' : 'Already created'}: ${request.concept} on ${card.label}, ${formatAtoms(BigInt(request.installment!.totalAtoms))} in ${r.occurrences.length} installments${values.scenario ? ` (simulated in ${values.scenario})` : ''}`,
    ...due.map((o) => `    ${String(o.sequence_no).padStart(2)}. ${o.due_on}  ${formatAtoms(o.expected_atoms)}`),
    '',
  ].join('\n'));
});

const cancelUsage = `Usage: monedero msi cancel <concept> --mode keep|settle|untrack [--date YYYY-MM-DD]
                           [--refund AMOUNT] [--settle AMOUNT] [--json]

The bank cancelled an MSI purchase. What was already charged stays.
  --mode keep      it refunded the purchase and keeps charging the installments
  --mode settle    it refunded the purchase and charged the installments left at once
  --mode untrack   no refund: the installments left are just not charged
  --date           when it refunded (and charged) it (default: today)
  --refund         the refund, if not the plan's total
  --settle         settling: what it charged, if not the sum of the installments left`;

const cancel = subcommand('cancel', cancelUsage, async (args, output) => {
  const { values, positionals } = parse(args, {
    mode: { type: 'string' }, date: { type: 'string' }, refund: { type: 'string' }, settle: { type: 'string' },
  }, cancelUsage);
  const plans = cancellablePlans(await api.schedules());
  const plan = pick(plans, required(positionals[0], 'the concept of the MSI plan', cancelUsage), (s) => [s.concept, s.id], 'MSI plan');
  const { mode } = pick(CANCEL_MODES, required(values.mode, '--mode', cancelUsage), (m) => m.names, 'mode');
  const request = purchaseCancellation({
    mode,
    date: dateOption(values.date, '--date') ?? today(),
    refundAtoms: values.refund === undefined ? undefined : amountOption(values.refund, cancelUsage),
    settleAtoms: values.settle === undefined ? undefined : amountOption(values.settle, cancelUsage),
  });
  const result = await api.cancelPurchase(plan.id, request);
  emit(result, output, (r) => ['', `  ${plan.concept}: ${r.created ? 'cancelled' : 'already cancelled'} (${r.status.toLowerCase()})`,
    ...cancellationPreview(plan, request).map((line) => `    ${line}`), ''].join('\n'));
});

export const msi: Command = {
  usage: `${msiUsage}\n\n${cancelUsage}`,
  run: (args, output) => (args[0] === 'cancel' ? cancel.run(args, output) : add.run(args, output)),
};

const fixedUsage = `Usage: monedero fixed add --account NAME --concept TEXT --amount AMOUNT [--day N] [--auto-pay]
                          [--shared-with NAME [--share 1/2] | --owed-to NAME] [--from YYYY-MM-DD]
                          [--scenario NAME] [--key KEY] [--json]

A monthly fixed charge. With --auto-pay the bank charges it to the account by
itself: confirm it once it did (schedules confirm NAME). Without it, it waits for
you to pay it with any account (expense add --pays NAME).
  --shared-with   someone who pays part of it (default share: 1/2)
  --owed-to       instead, it is owed to someone (e.g. an allowance): charge-due records
                  it as owed to them each time, and paying them settles it (settle NAME);
                  --account is the cash account you usually pay them from
  --from          first month it applies (default: tomorrow)
  --scenario      only simulated, in that scenario (see monedero scenario)`;

/** How a new fixed charge will be paid, in words. */
function describeFixed(scenario: string | undefined, owedTo: string | undefined, autoPay: boolean): string {
  if (scenario) return ` (simulated in ${scenario})`;
  if (owedTo) return ` (owed to ${owedTo}; settle NAME pays it)`;
  return autoPay ? ' (charged by the bank; confirm it)' : ' (paid by hand)';
}

export const fixed = subcommand('add', fixedUsage, async (args, output) => {
  const { values } = parse(args, {
    account: { type: 'string' }, concept: { type: 'string' }, amount: { type: 'string' }, day: { type: 'string' },
    'auto-pay': { type: 'boolean' }, 'shared-with': { type: 'string' }, share: { type: 'string' }, from: { type: 'string' }, key: { type: 'string' },
    scenario: { type: 'string' }, 'owed-to': { type: 'string' },
  }, fixedUsage);
  const catalog = await loadCatalog();
  const owedTo = values['owed-to'] === undefined ? undefined : choose(people(catalog), values['owed-to'], 'person');
  const account = owedTo
    ? chooseOrOnly(cashAccounts(catalog), values.account, 'cash account', '--account')
    : choose(scheduleAccounts(catalog), required(values.account, '--account', fixedUsage), 'account');
  const party = values['shared-with'] === undefined ? undefined : choose(people(catalog), values['shared-with'], 'person');
  const share = party ? parseShare(values.share ?? '1/2') : undefined;
  const request = fixedCharge({
    account,
    concept: required(values.concept, '--concept', fixedUsage),
    amountAtoms: amountOption(values.amount, fixedUsage),
    day: positiveIntOption(values.day, '--day'),
    autoPay: values['auto-pay'] ?? false,
    sharedWith: party && share ? { partyId: party.partyId, ...share } : undefined,
    owedTo: owedTo?.partyId,
    startsOn: dateOption(values.from, '--from') ?? addDays(today(), 1),
    key: values.key,
    scenarioId: values.scenario === undefined ? undefined : await scenarioId(values.scenario),
  });
  const created = await api.createSchedule(request);
  emit(created, output, (r) => `\n  ${r.created ? 'Created' : 'Already created'}: ${request.concept}, ${formatAtoms(BigInt(request.recurring!.expectedAtoms))} a month on ${account.label}${describeFixed(values.scenario, owedTo?.label, request.recurring?.autoPay ?? false)}\n`);
});
