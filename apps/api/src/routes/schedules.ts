import { type CreateSchedule, requests, type responses } from '@monedero/contract';
import { Hono } from 'hono';
import type { Database } from '../db/client.ts';
import { type Body, money, validator } from '../http.ts';
import { isUniqueViolation, retryOnConflict } from '../db/writes.ts';
import { uuidv7 } from '../ids.ts';
import { LedgerError } from '../ledger/post-transaction.ts';
import { acceptScenario, checkScenarioOpen, createScenario, listScenarios, setScenarioStatus } from '../ledger/scenarios.ts';
import { cancelPurchase, cancelSchedule, chargeDue, confirmOccurrence, installmentOccurrences, occurrenceBody, occurrenceQuery, syncRecurring } from '../ledger/schedules.ts';

function validate(input: CreateSchedule): void {
  if (input.type === 'INSTALLMENT') {
    const plan = input.installment;
    if (!plan || input.recurring) throw new LedgerError('INVALID_SCHEDULE', 'An installment schedule needs `installment` only');
    if (input.occurrences.length !== plan.installmentCount) {
      throw new LedgerError('INVALID_SCHEDULE', `Expected ${plan.installmentCount} occurrences, got ${input.occurrences.length}`);
    }
    const sum = input.occurrences.reduce((total, o) => total + o.expectedAtoms, 0n);
    if (sum !== plan.totalAtoms) {
      throw new LedgerError('INVALID_SCHEDULE', `Installments sum to ${sum} atoms, not the plan total ${plan.totalAtoms}`);
    }
  } else if (!input.recurring || input.installment) {
    throw new LedgerError('INVALID_SCHEDULE', 'A recurring schedule needs `recurring` only');
  }
}

/** MSI installment plans and recurring charges or income, with their occurrences. */
export function scheduleRoutes(db: Database, workspaceId: string): Hono {
  const app = new Hono();

  app.post('/schedules', validator('json', requests.createSchedule), async (c) => retryOnConflict(async () => {
    const sent = c.req.valid('json');
    // An installment plan sent without occurrences gets them from the card's cycles.
    const input = sent.type === 'INSTALLMENT' && sent.installment && sent.occurrences.length === 0
      ? { ...sent, occurrences: installmentOccurrences(sent.startsOn, sent.installment.totalAtoms, sent.installment.installmentCount, await closingDayOf(db, workspaceId, sent.accountId)) }
      : sent;
    validate(input);
    if (input.scenarioId) await checkScenarioOpen(db, workspaceId, input.scenarioId);

    const findExisting = () => db
      .selectFrom('schedule')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst();
    const alreadyCreated = async (scheduleId: string) =>
      c.json({ scheduleId, created: false, occurrences: await occurrenceIds(db, workspaceId, scheduleId) } satisfies Body<typeof responses.scheduleCreated>, 200);
    const existing = await findExisting();
    if (existing) return alreadyCreated(existing.id);

    const scheduleId = uuidv7();
    try {
      await db.transaction().execute(async (trx) => {
        await trx.insertInto('schedule').values({
          id: scheduleId,
          workspace_id: workspaceId,
          schedule_type: input.type,
          status: input.status,
          concept: input.concept,
          starts_on: input.startsOn,
          ends_on: input.endsOn ?? null,
          account_id: input.accountId,
          currency: 'MXN',
          idempotency_key: input.idempotencyKey,
          scenario_id: input.scenarioId ?? null,
        }).execute();

        if (input.installment) {
          await trx.insertInto('installment_plan').values({
            schedule_id: scheduleId,
            workspace_id: workspaceId,
            total_amount_atoms: input.installment.totalAtoms,
            installment_count: input.installment.installmentCount,
            // Installments are split in whole cents and the last absorbs the rest.
            rounding_mode: 'LAST_ABSORBS',
            shared_with_party_id: input.installment.sharedWithPartyId ?? null,
            share_numerator: input.installment.shareNumerator ?? null,
            share_denominator: input.installment.shareDenominator ?? null,
          }).execute();
        }
        if (input.recurring) {
          const r = input.recurring;
          await trx.insertInto('recurring_rule').values({
            schedule_id: scheduleId,
            workspace_id: workspaceId,
            direction: r.direction,
            expected_amount_atoms: r.expectedAtoms,
            cadence: r.cadence,
            expected_day: r.expectedDay ?? null,
            auto_pay: r.autoPay,
            shared_with_party_id: r.sharedWithPartyId ?? null,
            share_numerator: r.shareNumerator ?? null,
            share_denominator: r.shareDenominator ?? null,
            payee_party_id: r.payeePartyId ?? null,
          }).execute();
        }
        if (input.occurrences.length > 0) {
          await trx.insertInto('schedule_occurrence')
            .values(input.occurrences.map((o) => ({
              id: uuidv7(),
              workspace_id: workspaceId,
              schedule_id: scheduleId,
              sequence_no: o.sequenceNo,
              due_on: o.dueOn,
              expected_amount_atoms: o.expectedAtoms,
              state: o.state,
            })))
            .execute();
        }
      });
    } catch (error) {
      // A concurrent request with the same key created it first.
      const winner = isUniqueViolation(error) ? await findExisting() : undefined;
      if (winner) return alreadyCreated(winner.id);
      throw error;
    }
    return c.json({ scheduleId, created: true, occurrences: await occurrenceIds(db, workspaceId, scheduleId) } satisfies Body<typeof responses.scheduleCreated>, 201);
  }));

  app.get('/schedules', async (c) => {
    const schedules = await db
      .selectFrom('schedule as s')
      .innerJoin('financial_account as f', 'f.id', 's.account_id')
      .leftJoin('installment_plan as i', 'i.schedule_id', 's.id')
      .leftJoin('recurring_rule as r', 'r.schedule_id', 's.id')
      .select([
        's.id', 's.schedule_type', 's.concept', 's.status', 's.starts_on', 's.ends_on', 'f.stable_name as account',
        'i.total_amount_atoms', 'i.installment_count', 'r.direction', 'r.expected_amount_atoms', 'r.cadence',
      ])
      .where('s.workspace_id', '=', workspaceId)
      .where('s.scenario_id', 'is', null) // simulations are listed with their scenario
      .orderBy('s.starts_on')
      .execute();
    const occurrences = await db
      .selectFrom('schedule_occurrence')
      .select(['schedule_id', 'state', 'due_on', 'expected_amount_atoms'])
      .where('workspace_id', '=', workspaceId)
      .orderBy('due_on')
      .execute();

    return c.json(schedules.map((s) => {
      const own = occurrences.filter((o) => o.schedule_id === s.id);
      const pending = own.filter((o) => o.state === 'SCHEDULED');
      return {
        ...s,
        total_amount_atoms: s.total_amount_atoms === null ? null : money(s.total_amount_atoms),
        expected_amount_atoms: s.expected_amount_atoms === null ? null : money(s.expected_amount_atoms),
        fulfilled: own.filter((o) => o.state === 'FULFILLED').length,
        pending: pending.length,
        pending_atoms: money(pending.reduce((sum, o) => sum + o.expected_amount_atoms, 0n)),
        next_due_on: pending[0]?.due_on ?? null,
      };
    }) satisfies Body<typeof responses.scheduleSummary>[]);
  });

  // Creates the occurrences of recurring rules up to a date (nothing is charged).
  app.post('/schedules/sync', validator('json', requests.scheduleHorizon), async (c) => retryOnConflict(async () => {
    return c.json({ generated: await syncRecurring(db, workspaceId, c.req.valid('json').until) } satisfies Body<typeof responses.schedulesSynced>);
  }));

  // Charges the MSI installments due up to a date; fixed charges wait to be
  // confirmed or paid by hand. Idempotent, so a scheduled job (EventBridge in AWS)
  // can call it every day.
  app.post('/schedules/charge-due', validator('json', requests.scheduleHorizon), async (c) => retryOnConflict(async () => {
    const { until } = c.req.valid('json');
    const result = await chargeDue(db, workspaceId, until);
    return c.json({
      until,
      generated: result.generated,
      charged: result.charged.map(({ occurrence: o, transactionId, created }) => ({
        occurrence_id: o.id, concept: o.concept, due_on: o.due_on, amount_atoms: money(o.expected_amount_atoms), transaction_id: transactionId, created,
      })),
      waiting: result.waiting.map(occurrenceBody),
    } satisfies Body<typeof responses.chargeDueResult>);
  }));

  // The bank cancelled an MSI purchase: a refund, and the installments left go on,
  // are charged at once, or are just not tracked anymore.
  app.post('/schedules/:id/cancel-purchase', validator('param', requests.idParam), validator('json', requests.cancelPurchase), async (c) => retryOnConflict(async () => {
    const result = await cancelPurchase(db, workspaceId, c.req.valid('param').id, c.req.valid('json'));
    return c.json(result satisfies Body<typeof responses.purchaseCancelled>, result.created ? 201 : 200);
  }));

  // What is not paid yet will not be charged; what was paid stays.
  app.post('/schedules/:id/cancel', validator('param', requests.idParam), async (c) => retryOnConflict(async () => {
    return c.json({ cancelledOccurrences: await cancelSchedule(db, workspaceId, c.req.valid('param').id) } satisfies Body<typeof responses.scheduleCancelled>);
  }));

  // Records a fixed charge the bank charged by itself, as it really happened.
  app.post('/occurrences/:id/confirm', validator('param', requests.idParam), validator('json', requests.confirmOccurrence), async (c) => retryOnConflict(async () => {
    const result = await confirmOccurrence(db, workspaceId, c.req.valid('param').id, c.req.valid('json'));
    return c.json(result satisfies Body<typeof responses.transactionPosted>, result.created ? 201 : 200);
  }));

  // Simulations: scenarios of hypothetical plans the projection adds while active.
  app.post('/scenarios', validator('json', requests.createScenario), async (c) => retryOnConflict(async () => {
    const result = await createScenario(db, workspaceId, c.req.valid('json').name);
    return c.json(result satisfies Body<typeof responses.scenarioCreated>, result.created ? 201 : 200);
  }));

  app.get('/scenarios', async (c) => {
    const scenarios = await listScenarios(db, workspaceId);
    return c.json(scenarios.map((scenario) => ({
      ...scenario, plans: scenario.plans.map((plan) => ({ ...plan, amount_atoms: money(plan.amount_atoms) })),
    })) satisfies Body<typeof responses.scenario>[]);
  });

  // It happened: its plans become real and are charged from now on.
  app.post('/scenarios/:id/accept', validator('param', requests.idParam), async (c) => retryOnConflict(async () => {
    return c.json((await acceptScenario(db, workspaceId, c.req.valid('param').id)) satisfies Body<typeof responses.scenarioUpdated>);
  }));

  app.post('/scenarios/:id/archive', validator('param', requests.idParam), async (c) => retryOnConflict(async () => {
    return c.json((await setScenarioStatus(db, workspaceId, c.req.valid('param').id, 'ARCHIVED')) satisfies Body<typeof responses.scenarioUpdated>);
  }));

  app.post('/scenarios/:id/activate', validator('param', requests.idParam), async (c) => retryOnConflict(async () => {
    return c.json((await setScenarioStatus(db, workspaceId, c.req.valid('param').id, 'ACTIVE')) satisfies Body<typeof responses.scenarioUpdated>);
  }));

  app.get('/occurrences', validator('query', requests.occurrencesQuery), async (c) => {
    const { state, from, to } = c.req.valid('query');
    let query = occurrenceQuery(db, workspaceId).where('s.scenario_id', 'is', null);
    if (state) query = query.where('o.state', '=', state);
    if (from) query = query.where('o.due_on', '>=', from);
    if (to) query = query.where('o.due_on', '<=', to);
    return c.json((await query.execute()).map(occurrenceBody) satisfies Body<typeof responses.scheduledOccurrence>[]);
  });

  return app;
}

async function closingDayOf(db: Database, workspaceId: string, accountId: string): Promise<number | null> {
  const account = await db.selectFrom('financial_account').select('closing_day')
    .where('workspace_id', '=', workspaceId).where('id', '=', accountId).executeTakeFirst();
  return account?.closing_day ?? null;
}

async function occurrenceIds(db: Database, workspaceId: string, scheduleId: string) {
  return db
    .selectFrom('schedule_occurrence')
    .select(['id', 'sequence_no as sequenceNo', 'state'])
    .where('workspace_id', '=', workspaceId)
    .where('schedule_id', '=', scheduleId)
    .orderBy('sequence_no')
    .execute();
}
