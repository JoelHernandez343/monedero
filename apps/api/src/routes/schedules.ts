import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Database } from '../db/client.ts';
import { isoDate, money, positiveAtoms } from '../http.ts';
import { uuidv7 } from '../ids.ts';
import { LedgerError } from '../ledger/post-transaction.ts';

const occurrenceSchema = z.object({
  sequenceNo: z.number().int().positive(),
  dueOn: isoDate,
  expectedAtoms: positiveAtoms,
  state: z.enum(['SCHEDULED', 'SKIPPED', 'CANCELLED']).default('SCHEDULED'),
});

const createScheduleSchema = z.object({
  type: z.enum(['INSTALLMENT', 'RECURRING']),
  idempotencyKey: z.string().min(1),
  accountId: z.uuid(),
  concept: z.string().min(1),
  status: z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED']),
  startsOn: isoDate,
  endsOn: isoDate.optional(),
  installment: z.object({
    totalAtoms: positiveAtoms,
    installmentCount: z.number().int().positive(),
    roundingMode: z.enum(['HALF_EVEN', 'HALF_UP', 'LAST_ABSORBS']).default('LAST_ABSORBS'),
  }).optional(),
  recurring: z.object({
    direction: z.enum(['INFLOW', 'OUTFLOW']),
    expectedAtoms: positiveAtoms,
    cadence: z.enum(['WEEKLY', 'FORTNIGHTLY', 'MONTHLY', 'YEARLY']),
    expectedDay: z.number().int().min(1).max(31).optional(),
    autoPay: z.boolean().default(false),
    sharedWithPartyId: z.uuid().optional(),
    shareNumerator: z.number().int().positive().optional(),
    shareDenominator: z.number().int().positive().optional(),
  }).optional(),
  occurrences: z.array(occurrenceSchema).default([]),
});

type CreateSchedule = z.infer<typeof createScheduleSchema>;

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

  app.post('/schedules', zValidator('json', createScheduleSchema), async (c) => {
    const input = c.req.valid('json');
    validate(input);

    const existing = await db
      .selectFrom('schedule')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .executeTakeFirst();
    if (existing) {
      return c.json({ scheduleId: existing.id, created: false, occurrences: await occurrenceIds(db, existing.id) }, 200);
    }

    const scheduleId = uuidv7();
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
      }).execute();

      if (input.installment) {
        await trx.insertInto('installment_plan').values({
          schedule_id: scheduleId,
          workspace_id: workspaceId,
          total_amount_atoms: input.installment.totalAtoms,
          installment_count: input.installment.installmentCount,
          rounding_mode: input.installment.roundingMode,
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
    return c.json({ scheduleId, created: true, occurrences: await occurrenceIds(db, scheduleId) }, 201);
  });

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
    }));
  });

  return app;
}

async function occurrenceIds(db: Database, scheduleId: string) {
  return db
    .selectFrom('schedule_occurrence')
    .select(['id', 'sequence_no as sequenceNo', 'state'])
    .where('schedule_id', '=', scheduleId)
    .orderBy('sequence_no')
    .execute();
}
