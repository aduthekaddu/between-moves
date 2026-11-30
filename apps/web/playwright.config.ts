import { defineConfig } from '@playwright/test';
import { assertTestDatabaseReachable } from '@between-moves/db/test-database';
import { e2eEnvironment } from './e2e/environment';

const hostname = '127.0.0.1';
const port = process.env.E2E_PORT ?? '3100';
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65_535) {
  throw new Error('E2E_PORT must be a decimal integer between 1 and 65535.');
}
const baseURL = new URL(`http://${hostname}:${port}`).origin;

// Playwright starts webServer before globalSetup, and /healthz waits on PostgreSQL,
// so the database check runs here to fail before the build instead of after a timeout.
await assertTestDatabaseReachable();

const everyTestRan = ['./e2e/support/every-test-ran-reporter.ts'] as const;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI
    ? [['github'], ['html', { open: 'never' }], everyTestRan]
    : [['list'], everyTestRan],
  globalSetup: './e2e/global-setup.ts',
  use: {
    baseURL,
  },
  webServer: {
    command: `pnpm build && pnpm start --hostname ${hostname} --port ${port}`,
    url: new URL('/healthz', baseURL).href,
    env: e2eEnvironment(baseURL),
    // A server already on this port may use another database, so e2e always starts its own.
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
