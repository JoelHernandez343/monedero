import { api, type Fortnight, type Projection } from '../api.ts';
import { type Command, dateOption, parse, required, UsageError } from '../cli.ts';
import { addDays, today } from '../dates.ts';
import { formatAtoms } from '../money.ts';
import { loadCatalog, people } from '../movements.ts';
import { emit } from '../output.ts';
import { choose } from './movement.ts';
import { balanceInWords } from './settle.ts';

const usage = `Usage: monedero party <person> [--date YYYY-MM-DD] [--json]

Your balance with someone in the fortnight of a date (default: today), like a
sheet: what they owe you, what you owe them, what was paid, and what is left.
What is still to come (shares of fixed charges and MSI, what you owe them each
fortnight) is projected; what you owe them is paid in the fortnight.`;

export interface PartyLine { date: string; description: string; atoms: string; projected: boolean }

export interface PartyFortnight {
  party: string;
  fortnight: Fortnight;
  opening: bigint;
  theyOwe: PartyLine[];
  youOwe: PartyLine[];
  /** Paid in the fortnight: positive when you paid them, negative when they paid you. */
  settled: bigint;
  /** What you still owe them in it, to pay before it ends. */
  toSettle: bigint;
  closing: bigint;
}

const fortnightOf = async (date: string): Promise<Fortnight> => {
  const found = (await api.fortnights(date, date))[0];
  if (!found) throw new UsageError(`No fortnight holds ${date}: record a salary or expect one (income expect)`);
  return found;
};

/**
 * Someone's fortnight: what was recorded up to today, and what the projection
 * expects for the rest of it.
 */
export async function partyFortnight(person: { partyId: string; label: string }, date: string): Promise<PartyFortnight> {
  const fortnight = await fortnightOf(date);
  const now = today();
  const recordedTo = fortnight.ends_on < now ? fortnight.ends_on : now;
  const [recorded, projection] = await Promise.all([
    fortnight.starts_on <= now ? api.partyStatement(person.partyId, fortnight.starts_on, recordedTo) : undefined,
    fortnight.ends_on > now ? api.projection(now, fortnight.ends_on) : undefined,
  ]);
  const coming = comingWith(person.label, fortnight, projection, now);
  const fromRecord = (side: 'THEY_OWE' | 'YOU_OWE') => (recorded?.lines ?? [])
    .filter((l) => l.side === side)
    .map((l) => ({ date: l.date, description: l.description, atoms: side === 'YOU_OWE' ? String(-BigInt(l.atoms)) : l.atoms, projected: false }));
  const projectedRow = projection?.fortnights.find((f) => f.starts_on <= fortnight.ends_on && f.ends_on >= fortnight.starts_on)
    ?.parties.find((p) => p.party === person.label);
  const opening = recorded ? BigInt(recorded.opening_atoms) : BigInt(projectedRow?.opening_atoms ?? '0');
  const settled = BigInt(recorded?.settled_atoms ?? '0');
  const toSettle = BigInt(projectedRow?.settle_atoms ?? '0');
  const closing = projectedRow ? BigInt(projectedRow.closing_atoms) : BigInt(recorded?.closing_atoms ?? '0');
  return {
    party: person.label, fortnight, opening, settled, toSettle, closing,
    theyOwe: [...fromRecord('THEY_OWE'), ...coming.filter((l) => BigInt(l.atoms) > 0n)],
    youOwe: [...fromRecord('YOU_OWE'), ...coming.filter((l) => BigInt(l.atoms) < 0n).map((l) => ({ ...l, atoms: String(-BigInt(l.atoms)) }))],
  };
}

/** What the projection expects with someone in the rest of a fortnight, after today. */
function comingWith(name: string, fortnight: Fortnight, projection: Projection | undefined, now: string): PartyLine[] {
  const after = fortnight.starts_on > now ? fortnight.starts_on : addDays(now, 1);
  return (projection?.items ?? [])
    .filter((item) => item.party === name && item.date >= after && item.date <= fortnight.ends_on)
    .map((item) => ({ date: item.date, description: item.concept, atoms: item.party_atoms, projected: true }));
}

const sumOf = (lines: PartyLine[]) => lines.reduce((sum, l) => sum + BigInt(l.atoms), 0n);

/** The fortnight as two columns, like the sheet: their side and yours, then the balance. */
export function partyLines(f: PartyFortnight): string[] {
  const cell = (line: PartyLine | undefined) => (line
    ? `${`${line.description}${line.projected ? ' *' : ''}`.slice(0, 26).padEnd(26)} ${formatAtoms(line.atoms).padStart(11)}`
    : ''.padEnd(38));
  const rows = Array.from({ length: Math.max(f.theyOwe.length, f.youOwe.length, 1) }, (_, i) => `  ${cell(f.theyOwe[i])}   ${cell(f.youOwe[i])}`.trimEnd());
  const total = (label: string, lines: PartyLine[]) => `${label.padEnd(26)} ${formatAtoms(sumOf(lines)).padStart(11)}`;
  const paid = f.settled === 0n ? [] : [`  ${f.settled > 0n ? 'You paid them' : 'They paid you'}${formatAtoms(f.settled > 0n ? f.settled : -f.settled).padStart(28)}`];
  return [
    `${f.party.toUpperCase()} · fortnight ${f.fortnight.starts_on} → ${f.fortnight.ends_on}${f.fortnight.projected ? ' (projected)' : ''}`,
    '',
    `  ${'They owe you'.padEnd(38)}   You owe them`,
    ...rows,
    `  ${total('Total', f.theyOwe)}   ${total('Total', f.youOwe)}`,
    '',
    `  Before it: ${balanceInWords(f.party, f.opening)}`,
    ...paid,
    ...(f.toSettle > 0n ? [`  To pay them in it${formatAtoms(f.toSettle).padStart(24)}`] : []),
    `  After it: ${balanceInWords(f.party, f.closing)}`,
    ...(f.theyOwe.concat(f.youOwe).some((l) => l.projected) ? ['  * still to come'] : []),
  ];
}

export const party: Command = {
  usage,
  async run(args, output) {
    const { values, positionals } = parse(args, { date: { type: 'string' } }, usage);
    const person = choose(people(await loadCatalog()), required(positionals[0], 'the person', usage), 'person');
    const fortnight = await partyFortnight(person, dateOption(values.date, '--date') ?? today());
    emit(fortnight, output, (f) => ['', ...partyLines(f), ''].join('\n'));
  },
};
