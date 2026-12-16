import { fileURLToPath } from 'node:url';

if (!/^bm-verify-[a-f0-9]{24}$/.test(process.env.TEST_DATABASE_CONTAINER ?? '')) {
  throw new Error('Start a disposable database with run.sh');
}

const { default: base } = await import('../../../apps/web/playwright.config.ts');
const web = fileURLToPath(new URL('../../../apps/web/', import.meta.url));
const testDir = `${web}e2e`;
const executablePath = process.env.CHROMIUM_PATH;

export default {
  ...base,
  retries: 0,
  globalSetup: `${testDir}/global-setup.ts`,
  reporter: [['list'], [`${testDir}/support/every-test-ran-reporter.ts`]],
  webServer: { ...base.webServer, cwd: web },
  use: { ...base.use, actionTimeout: 12000, launchOptions: { executablePath } },
  projects: [
    { name: 'doctor', testDir, testMatch: '**/healthz.spec.ts' },
    {
      name: 'journey',
      dependencies: ['doctor'],
      testDir: import.meta.dirname,
      testMatch: '**/house.spec.mts',
      timeout: 120_000,
    },
    {
      name: 'checks',
      dependencies: ['doctor'],
      testDir,
      testMatch:
        /\/(invitation-redemption|game-seat-acceptance|move-entry|season-close|closing-book)\.spec\.ts$/,
    },
  ],
};
