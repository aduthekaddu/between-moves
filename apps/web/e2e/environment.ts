import { requireE2eAppDatabaseUrl } from '@between-moves/db/test-database';

/** The Better Auth secret the E2E app runs with and the specs sign session cookies with. */
export const e2eAuthSecret = 'e2e-better-auth-secret-at-least-32-characters';

export function e2eEnvironment(origin: string): Record<string, string> {
  const inheritedEnvironment = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

  return {
    ...inheritedEnvironment,
    DATABASE_URL: requireE2eAppDatabaseUrl(),
    BETTER_AUTH_SECRET: e2eAuthSecret,
    APP_ORIGIN: origin,
    RESEND_API_KEY: 're_e2e_key',
    RESEND_WEBHOOK_SECRET: 'whsec_e2e_secret',
    REALTIME_APP_ID: 'realtime-e2e-app',
    REALTIME_SERVER_KEY: 'realtime-e2e-server-key',
    REALTIME_PUBLIC_KEY: 'realtime-e2e-public-key',
    ANALYSIS_WORKER_URL: 'http://127.0.0.1:3101',
    ANALYSIS_WORKER_SECRET: 'analysis-e2e-secret',
    UPSTASH_REDIS_REST_URL: 'https://rate-limit.e2e.example.test',
    UPSTASH_REDIS_REST_TOKEN: 'upstash-e2e-token',
    APP_ENV: 'local',
    BUILD_ID: 'e2e-build',
  };
}
