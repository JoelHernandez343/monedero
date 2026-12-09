import type { Database } from '../db/client.ts';
import { uuidv7 } from '../ids.ts';
import { LedgerError } from './errors.ts';

// Simulations. A scenario groups hypothetical plans (an MSI purchase, one more
// fixed charge) that the projection adds while the scenario is active; nothing
// of it is ever charged. Accepting a scenario makes its plans real; archiving it
// keeps them out of the projection.

/** Creates a scenario, or returns the one with that name. */
export async function createScenario(db: Database, workspaceId: string, name: string) {
  const existing = await db.selectFrom('scenario').select('id')
    .where('workspace_id', '=', workspaceId).where('name', '=', name).executeTakeFirst();
  if (existing) return { scenarioId: existing.id, created: false };
  const id = uuidv7();
  await db.insertInto('scenario')
    .values({ id, workspace_id: workspaceId, name, baseline_as_of: new Date(), status: 'ACTIVE' })
    .onConflict((oc) => oc.columns(['workspace_id', 'name']).doNothing())
    .execute();
  const created = await db.selectFrom('scenario').select('id')
    .where('workspace_id', '=', workspaceId).where('name', '=', name).executeTakeFirstOrThrow();
  return { scenarioId: created.id, created: created.id === id };
}

/** Every scenario with its plans. */
export async function listScenarios(db: Database, workspaceId: string) {
  const [scenarios, plans] = await Promise.all([
    db.selectFrom('scenario').select(['id', 'name', 'status']).where('workspace_id', '=', workspaceId).orderBy('name').execute(),
    db.selectFrom('schedule as s')
      .innerJoin('financial_account as f', 'f.id', 's.account_id')
      .leftJoin('installment_plan as i', 'i.schedule_id', 's.id')
      .leftJoin('recurring_rule as r', 'r.schedule_id', 's.id')
      .select(['s.id', 's.scenario_id', 's.concept', 's.schedule_type', 's.starts_on', 'f.stable_name as account',
        'i.total_amount_atoms', 'i.installment_count', 'r.expected_amount_atoms'])
      .where('s.workspace_id', '=', workspaceId)
      .where('s.scenario_id', 'is not', null)
      .where('s.status', '=', 'ACTIVE')
      .orderBy('s.starts_on')
      .execute(),
  ]);
  const byScenario = Map.groupBy(plans, (plan) => plan.scenario_id);
  return scenarios.map((scenario) => ({
    ...scenario,
    plans: (byScenario.get(scenario.id) ?? []).map((plan) => ({
      schedule_id: plan.id, concept: plan.concept, schedule_type: plan.schedule_type, account: plan.account, starts_on: plan.starts_on,
      amount_atoms: plan.total_amount_atoms ?? plan.expected_amount_atoms ?? 0n, installment_count: plan.installment_count,
    })),
  }));
}

/** Ids of the scenarios a projection adds: the active ones, none, or those asked for. */
export async function scenariosToProject(db: Database, workspaceId: string, which: string): Promise<Map<string, string>> {
  if (which === 'none') return new Map();
  const query = db.selectFrom('scenario').select(['id', 'name']).where('workspace_id', '=', workspaceId);
  const rows = which === 'active'
    ? await query.where('status', '=', 'ACTIVE').execute()
    : await query.where('id', 'in', which.split(',')).execute();
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function scenarioOf(db: Database, workspaceId: string, id: string) {
  const scenario = await db.selectFrom('scenario').select(['id', 'status'])
    .where('workspace_id', '=', workspaceId).where('id', '=', id).executeTakeFirst();
  if (!scenario) throw new LedgerError('UNKNOWN_SCENARIO', `Unknown scenario ${id}`);
  return scenario;
}

/** A new plan may join a scenario that is not archived. */
export async function checkScenarioOpen(db: Database, workspaceId: string, id: string) {
  const scenario = await scenarioOf(db, workspaceId, id);
  if (scenario.status === 'ARCHIVED') throw new LedgerError('INVALID_SCENARIO', 'That scenario is archived');
}

/**
 * It happened: the scenario's active plans become real (charge-due charges what
 * is due of them from now on) and the scenario is archived, now empty.
 */
export async function acceptScenario(db: Database, workspaceId: string, id: string) {
  await scenarioOf(db, workspaceId, id);
  return db.transaction().execute(async (trx) => {
    const moved = await trx.updateTable('schedule').set({ scenario_id: null })
      .where('workspace_id', '=', workspaceId).where('scenario_id', '=', id).where('status', '=', 'ACTIVE')
      .executeTakeFirst();
    await trx.updateTable('scenario').set({ status: 'ARCHIVED' })
      .where('workspace_id', '=', workspaceId).where('id', '=', id).execute();
    return { scenarioId: id, status: 'ARCHIVED', plans: Number(moved.numUpdatedRows) };
  });
}

/** Stops (ARCHIVED) or resumes (ACTIVE) projecting a scenario; its plans stay simulated. */
export async function setScenarioStatus(db: Database, workspaceId: string, id: string, status: 'ACTIVE' | 'ARCHIVED') {
  await scenarioOf(db, workspaceId, id);
  await db.updateTable('scenario').set({ status }).where('workspace_id', '=', workspaceId).where('id', '=', id).execute();
  const plans = await db.selectFrom('schedule').select((eb) => eb.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', workspaceId).where('scenario_id', '=', id).where('status', '=', 'ACTIVE').executeTakeFirstOrThrow();
  return { scenarioId: id, status, plans: Number(plans.count) };
}
