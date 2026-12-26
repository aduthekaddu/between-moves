import { createDatabase, type Database } from '@between-moves/db/database';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import {
  resetTwoHousesWithMembers,
  twoHousesWithMembers,
  type HouseMemberFixture,
} from '@between-moves/db/testing';
import { expect } from '@playwright/test';
import { test } from './support/app-origin';
import { sessionCookie, signedCookie } from './support/auth';

const testDatabaseUrl = requireTestDatabaseUrl();

test.describe('signing out', () => {
  let database: Database;
  let member: HouseMemberFixture;

  test.beforeAll(() => {
    database = createDatabase(testDatabaseUrl);
  });

  test.beforeEach(async () => {
    await resetTwoHousesWithMembers(database.pool);
    member = (await twoHousesWithMembers(database.pool)).first.member;
    await database.pool.query(
      `insert into sessions (id, user_id, token, expires_at)
       values ($1, $2, $3, '2099-01-01T00:00:00.000Z')`,
      [member.sessionId, member.userId, member.sessionToken],
    );
  });

  test.afterAll(async () => {
    await resetTwoHousesWithMembers(database.pool);
    await database.close();
  });

  test('ends the session and sends the Member to sign in', async ({ page, origin }) => {
    await page.context().addCookies([await sessionCookie(member.sessionToken, origin)]);
    await page.goto('/account');
    await expect(page.getByRole('heading', { level: 1, name: 'Ada' })).toBeVisible();

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL('/sign-in');

    // The old cookie no longer works, even when someone kept a copy of it.
    const viewer = await page.request.get('/api/viewer', {
      headers: { cookie: await signedCookie(member.sessionToken) },
    });
    expect(viewer.status()).toBe(401);
    await page.goto('/account');
    await expect(page).toHaveURL('/sign-in');
  });
});
