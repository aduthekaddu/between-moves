import { spawn } from 'node:child_process';
import { expect } from '@playwright/test';
import { e2eEnvironment } from './environment';
import { test } from './support/app-origin';

test('[BM-003] app boot aborts and names only an invalid configuration key', async ({ origin }) => {
  const environment = e2eEnvironment(origin);
  expect(environment.REALTIME_SERVER_KEY).toBeTruthy();
  // An explicit empty value stays invalid even when Next loads a local .env file.
  environment.REALTIME_SERVER_KEY = '';

  const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(
      'pnpm',
      ['exec', 'next', 'start', '--hostname', new URL(origin).hostname, '--port', '0'],
      {
        cwd: process.cwd(),
        env: { ...environment, NODE_ENV: 'production' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('Invalid-config app startup did not abort'));
    }, 15_000);

    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.once('error', reject);
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve({ code, output });
    });
  });

  expect(result.code).not.toBe(0);
  expect(result.output).toContain('REALTIME_SERVER_KEY');

  const secretValues = [
    environment.BETTER_AUTH_SECRET,
    environment.RESEND_API_KEY,
    environment.RESEND_WEBHOOK_SECRET,
    environment.REALTIME_PUBLIC_KEY,
    environment.ANALYSIS_WORKER_SECRET,
  ];
  for (const value of secretValues) {
    expect(result.output).not.toContain(value);
  }
});
