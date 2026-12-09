import type { Database } from '../db/client.ts';

/** An installment plan with nothing left to pay is completed. */
export async function completeFinishedPlans(db: Database, workspaceId: string) {
  await db.updateTable('schedule')
    .set({ status: 'COMPLETED' })
    .where('workspace_id', '=', workspaceId)
    .where('schedule_type', '=', 'INSTALLMENT')
    .where('status', '=', 'ACTIVE')
    .where((eb) => eb.not(eb.exists(
      eb.selectFrom('schedule_occurrence as o').select('o.id').whereRef('o.schedule_id', '=', 'schedule.id').where('o.state', '=', 'SCHEDULED'),
    )))
    .execute();
}
