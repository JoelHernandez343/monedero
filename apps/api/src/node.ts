// Node 24 entry point (the Lambda runtime): `mise run api:node`.
import { serve } from '@hono/node-server';
import { appFromEnv } from './runtime.ts';

const { app, config } = appFromEnv();

serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`API (Node ${process.version}) on http://localhost:${info.port}`);
});
