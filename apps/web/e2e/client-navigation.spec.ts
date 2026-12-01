import { createDatabase, type Database } from '@between-moves/db/database';
import {
  resetTwoHousesWithMembers,
  twoHousesWithMembers,
  type TwoHousesWithMembers,
} from '@between-moves/db/testing';
import { requireTestDatabaseUrl } from '@between-moves/db/test-database';
import { expect, test, type Page } from '@playwright/test';
import { signedCookie } from './support/auth';

/**
 * An internal link must navigate in the client. A full document load wipes anything the page
 * holds in memory, so each check plants a marker on `window` and asserts it survives the click.
 */
const testDatabaseUrl = requireTestDatabaseUrl();
const marker = 'client-navigation-marker';
let database: Database;
let world: TwoHousesWithMembers;

async function plantMarker(page: Page): Promise<void> {
  await page.evaluate((value) => {
    (window as unknown as { __navigationMarker?: string }).__navigationMarker = value;
  }, marker);
}

async function expectMarkerKept(page: Page): Promise<void> {
  expect(
    await page.evaluate(
      () => (window as unknown as { __navigationMarker?: string }).__navigationMarker,
    ),
  ).toBe(marker);
}

test.describe('client navigation', () => {
  test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });

  test.beforeAll(async () => {
    database = createDatabase(testDatabaseUrl);
    await resetTwoHousesWithMembers(database.pool);
    world = await twoHousesWithMembers(database.pool);
    await database.pool.query(
      `insert into sessions (id, user_id, token, expires_at)
       values ($1, $2, $3, '2099-01-01T00:00:00.000Z')`,
      [world.first.member.sessionId, world.first.member.userId, world.first.member.sessionToken],
    );
  });

  test.afterAll(async () => {
    if (!database) return;
    await resetTwoHousesWithMembers(database.pool);
    await database.close();
  });

  test.beforeEach(async ({ page }) => {
    const token = world.first.member.sessionToken;
    await page.setExtraHTTPHeaders({
      cookie: await signedCookie(token),
    });
  });

  test('the masthead moves between the rooms, the House brand and Account without a page load', async ({
    page,
  }) => {
    const base = `/h/${world.first.houseId}`;
    await page.goto(base);
    await plantMarker(page);
    const masthead = page.locator('header.app-masthead');

    await masthead.getByRole('link', { name: 'Season' }).click();
    await expect(page).toHaveURL(`${base}/season`);
    await expect(masthead.getByRole('link', { name: 'Season' })).toHaveAttribute(
      'aria-current',
      'page',
    );

    await masthead.getByRole('link', { name: 'Members' }).click();
    await expect(page).toHaveURL(`${base}/members`);
    await masthead.getByRole('link', { name: 'Puzzles' }).click();
    await expect(page).toHaveURL(`${base}/puzzles`);
    await masthead.getByRole('link', { name: 'Games' }).click();
    await expect(page).toHaveURL(base);
    await masthead.getByRole('link', { name: 'Account' }).click();
    await expect(page).toHaveURL('/account');
    await expect(page.getByRole('heading', { name: 'Your Houses' })).toBeVisible();
    await expectMarkerKept(page);

    await page.getByRole('link', { name: world.first.name }).click();
    await expect(page).toHaveURL(base);
    await expectMarkerKept(page);

    await masthead.getByRole('link', { name: 'Season' }).click();
    await expect(page).toHaveURL(`${base}/season`);
    await masthead.getByRole('link', { name: new RegExp(world.first.name) }).click();
    await expect(page).toHaveURL(base);
    await expectMarkerKept(page);
  });

  test('the closed New Game page sends the Member to the Season or Members page without a page load', async ({
    page,
  }) => {
    const base = `/h/${world.first.houseId}`;
    await page.goto(`${base}/games/new`);
    await plantMarker(page);
    const closed = page.locator('.new-game-closed__action');
    const href = await closed.first().getAttribute('href');
    await closed.first().click();
    await expect(page).toHaveURL(href ?? '');
    await expectMarkerKept(page);
  });

  test('the links around the House home move to their pages without a page load', async ({
    page,
  }) => {
    const base = `/h/${world.first.houseId}`;
    await page.goto(base);
    await plantMarker(page);
    await page.getByRole('link', { name: 'Open the Season table' }).click();
    await expect(page).toHaveURL(`${base}/season`);
    await expectMarkerKept(page);
  });
});
