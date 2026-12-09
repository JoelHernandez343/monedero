import { sql } from 'kysely';
import type { Database } from '../db/client.ts';
import { LedgerError } from './errors.ts';

// The balance with someone, from their account (role RECEIVABLE): positive when
// they owe you, negative when you owe them. Their share of a purchase raises it,
// what you owe them lowers it, and settling brings it back toward zero.

type Side = 'THEY_OWE' | 'YOU_OWE' | 'SETTLED';

/** Paying someone, or being paid by them: neither owes more, the balance moves toward zero. */
const SETTLING = new Set(['SETTLEMENT', 'REIMBURSEMENT']);

/** What was recorded with someone from `from` to `to`, with the balance before and after. */
export async function statement(db: Database, workspaceId: string, partyId: string, from: string, to: string) {
  const account = await db
    .selectFrom('ledger_account as a')
    .innerJoin('party as p', 'p.id', 'a.party_id')
    .select(['a.id', 'p.display_name'])
    .where('a.workspace_id', '=', workspaceId)
    .where('a.party_id', '=', partyId)
    .where('a.role', '=', 'RECEIVABLE')
    .executeTakeFirst();
  if (!account) throw new LedgerError('UNKNOWN_ACCOUNT', 'That person has no account of their own');

  const entries = db
    .selectFrom('ledger_entry as e')
    .innerJoin('financial_transaction as t', 't.id', 'e.transaction_id')
    .where('e.workspace_id', '=', workspaceId)
    .where('e.ledger_account_id', '=', account.id)
    .where('e.status', '=', 'POSTED')
    .where('e.reality', '=', 'ACTUAL');
  const [opening, lines] = await Promise.all([
    entries.select((eb) => sql<bigint>`coalesce(sum(${eb.ref('e.amount_atoms')}), 0)::bigint`.as('balance'))
      .where('e.effective_date', '<', from).executeTakeFirstOrThrow(),
    entries.select(['e.effective_date', 'e.transaction_id', 't.description', 't.transaction_type', 'e.amount_atoms'])
      .where('e.effective_date', '>=', from).where('e.effective_date', '<=', to)
      .orderBy('e.effective_date').orderBy('t.id')
      .execute(),
  ]);

  const sideOf = (type: string, atoms: bigint): Side => (SETTLING.has(type) ? 'SETTLED' : atoms > 0n ? 'THEY_OWE' : 'YOU_OWE');
  const sumOf = (side: Side) => lines.filter((l) => sideOf(l.transaction_type, l.amount_atoms) === side).reduce((sum, l) => sum + l.amount_atoms, 0n);
  const closing = lines.reduce((sum, l) => sum + l.amount_atoms, opening.balance);
  return {
    partyId, party: account.display_name, from, to,
    opening: opening.balance,
    lines: lines.map((l) => ({
      date: l.effective_date, transactionId: l.transaction_id, description: l.description,
      side: sideOf(l.transaction_type, l.amount_atoms), atoms: l.amount_atoms,
    })),
    theyOwe: sumOf('THEY_OWE'),
    youOwe: -sumOf('YOU_OWE'),
    settled: sumOf('SETTLED'),
    closing,
  };
}
