import { test as base } from '@playwright/test';

export const test = base.extend<{ origin: string }>({
  origin: async ({ baseURL }, provide) => {
    if (!baseURL) throw new Error('Playwright baseURL is required for the E2E origin.');
    await provide(new URL(baseURL).origin);
  },
});
