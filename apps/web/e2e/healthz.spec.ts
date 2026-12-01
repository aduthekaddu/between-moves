import { expect, test } from '@playwright/test';

test('[BM-004] GET /healthz preserves app metadata and reports database readiness', async ({
  request,
}) => {
  const response = await request.get('/healthz');

  const configuredPort = process.env.E2E_PORT;
  if (configuredPort !== undefined) {
    expect(new URL(response.url()).port || '80').toBe(configuredPort);
  }

  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  await expect(response.json()).resolves.toMatchObject({
    status: 'ok',
    app: {
      name: 'between-moves',
      version: '0.0.0',
    },
    build: {
      id: expect.any(String),
      environment: expect.any(String),
    },
    database: {
      status: 'reachable',
    },
  });
});
