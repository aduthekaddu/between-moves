import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const script = fileURLToPath(new URL('./migrate-cli.ts', import.meta.url));

it.each([
  { APP_ENV: 'production' },
  { APP_ENV: 'local', VERCEL_ENV: 'production' },
  { APP_ENV: undefined },
  { APP_ENV: 'unexpected' },
])('refuses migration down before opening a connection for %o', (environment) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', script, 'down'], {
    encoding: 'utf8',
    env: { ...environment, DATABASE_URL: 'invalid-for-test' },
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Production migrations are forward-only');
});
