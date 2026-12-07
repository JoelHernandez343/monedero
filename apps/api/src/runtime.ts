import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createDatabase } from './db/client.ts';

/** Builds the app from environment variables; shared by every entry point. */
export function appFromEnv() {
  const config = loadConfig();
  const db = createDatabase(config.databaseUrl);
  const app = createApp(db, config.workspaceId);
  return { app, config, db };
}
