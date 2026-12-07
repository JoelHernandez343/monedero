export interface Config {
  databaseUrl: string;
  workspaceId: string;
  port: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing environment variable ${name}`);
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    databaseUrl: required(env, 'DATABASE_URL'),
    // Fixed workspace until authentication (Cognito) exists.
    workspaceId: required(env, 'MONEDERO_WORKSPACE_ID'),
    port: Number(env.PORT ?? 3000),
  };
}
