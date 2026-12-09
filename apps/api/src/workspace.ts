import type { Database } from './db/client.ts';
import { todayIn } from './dates.ts';

/** The workspace's time zone: dates like a card's closing or "today" are the date there. */
export async function workspaceTimeZone(db: Database, workspaceId: string): Promise<string> {
  const workspace = await db.selectFrom('workspace').select('timezone').where('id', '=', workspaceId).executeTakeFirstOrThrow();
  return workspace.timezone;
}

/** Today's date where the workspace is. */
export const workspaceToday = async (db: Database, workspaceId: string) => todayIn(await workspaceTimeZone(db, workspaceId));
