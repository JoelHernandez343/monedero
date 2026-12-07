// Local development entry point for Bun: `mise run api:dev`.
// Bun serves a default export with `fetch`; no Bun-specific API is used.
import { appFromEnv } from './runtime.ts';

const { app, config } = appFromEnv();
console.log(`API (Bun) on http://localhost:${config.port}`);

export default { port: config.port, fetch: app.fetch };
