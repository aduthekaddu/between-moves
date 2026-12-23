import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from '../../../apps/web/e2e/support/app-origin.ts';
import { sessionCookie } from '../../../apps/web/e2e/support/auth.ts';
import { e2eAuthSecret } from '../../../apps/web/e2e/environment.ts';
import { AesGcmMagicLinkDeliveryCodec } from '../../../packages/adapters/src/magic-link-delivery-codec.ts';
import { createDatabase } from '../../../packages/db/src/database.ts';
import { requireTestDatabaseUrl } from '../../../packages/db/src/test-database/index.ts';
import { twoHousesWithMembers } from '../../../packages/db/src/testing/index.ts';
import { generateUuidV7 } from '../../../packages/adapters/src/uuid-v7.ts';
import { createSeasonScoringConsumer } from '../../../packages/application/src/seasons/scoring.ts';
import { createOutboxDispatcher } from '../../../packages/application/src/delivery/dispatcher.ts';
import { PgSeasonScoringRepository } from '../../../packages/db/src/pg-season-scoring-repository.ts';
import { PgOutboxRepository } from '../../../packages/db/src/outbox-repository.ts';
import { GAME_COMPLETED_SCORING_TOPIC } from '../../../packages/domain/src/seasons/scoring.ts';
import { createDeliveryMetricStubs } from '../../../packages/observability/src/delivery-metrics.ts';

const { expect } = test;
const email = 'rook@example.test';
const title = 'Friday tables';

test('An invitee wins a game and reads it in the Closing Book', async ({
  browser,
  page: member,
  origin,
  request,
}, info) => {
  const health = await request.get('/healthz');
  expect(await health.json()).toMatchObject({
    app: { name: 'between-moves' },
    build: { id: 'e2e-build', environment: 'local' },
    database: { status: 'reachable' },
  });

  const db = createDatabase(requireTestDatabaseUrl());
  const owner = await browser.newPage();
  try {
    const { first } = await twoHousesWithMembers(db.pool);
    const ada = first.member;
    const home = `/h/${first.houseId}`;
    await db.pool.query(
      "insert into sessions (id, user_id, token, expires_at) values ($1,$2,$3,now()+interval '1 hour')",
      [ada.sessionId, ada.userId, ada.sessionToken],
    );
    await owner.context().addCookies([await sessionCookie(ada.sessionToken, origin)]);
    await member.setViewportSize({ width: 360, height: 800 });
    const external = new Set<string>();
    for (const page of [owner, member]) {
      await page.route('**/*', (route) => {
        const target = new URL(route.request().url()).origin;
        if (target === origin) return route.continue();
        external.add(target);
        return route.abort();
      });
    }
    const capture = async (name: string) => {
      await member.screenshot({ path: info.outputPath(name + '.png'), fullPage: true });
      console.log(name);
    };

    await owner.goto(home);
    await owner.getByRole('link', { name: 'Members and invitations' }).click();
    await expect(owner.getByRole('heading', { name: 'Invite someone' })).toBeVisible();
    await owner.goto(home);
    await owner.getByRole('link', { name: 'Members', exact: true }).click();
    await owner.getByRole('button', { name: 'Create invitation link' }).click();
    const invitation = new URL(await owner.getByLabel('Invitation link').inputValue());
    expect(invitation.origin).toBe(origin);
    await member.goto(invitation.href);
    const address = member.getByLabel('Email address');
    const send = member.getByRole('button', { name: 'Send me a sign-in link' });
    for (const value of ['', 'invalid', 'x'.repeat(512)]) {
      await address.fill(value);
      await send.click();
      expect(await address.evaluate((field: HTMLInputElement) => field.validity.valid)).toBe(false);
    }
    await address.fill(email);
    await capture('01-invitation');
    await send.dblclick();
    await expect(member.getByRole('heading', { level: 1 })).toHaveText(
      'Your way back is in the post.',
    );
    const queued = await db.pool.query(
      "select payload->>'sealed' as sealed from outbox_events where topic = 'identity.magic-link-email.requested'",
    );
    expect(queued.rowCount).toBe(1);
    const mail = await new AesGcmMagicLinkDeliveryCodec(e2eAuthSecret).open(queued.rows[0].sealed);
    expect(mail.email).toBe(email);
    expect(new URL(mail.signInUrl).origin).toBe(origin);
    await member.goto(mail.signInUrl);
    await expect(member).toHaveURL(home);
    await member.reload();
    await expect(member.getByRole('heading', { level: 1 })).toHaveText(first.name);
    const joined = await db.pool.query(
      'select m.role, m.status from memberships m join users u on u.id=m.user_id where m.house_id=$1 and u.email=$2',
      [first.houseId, email],
    );
    expect(joined.rows).toEqual([{ role: 'member', status: 'active' }]);
    await capture('02-joined');

    await owner.getByRole('link', { name: 'Season', exact: true }).click();
    await owner.getByLabel('Season title').fill(title);
    const start = await owner.getByLabel('Season starts').inputValue();
    const tomorrow = (new Date(start).getUTCDay() + 1) % 7;
    await owner.getByLabel('Weekday').selectOption(String(tomorrow));
    await owner.getByRole('button', { name: 'Open the Season' }).click();
    await expect(owner.getByText('Season active', { exact: true })).toBeVisible();
    await owner.goto(home);
    await owner.getByRole('complementary').getByRole('link', { name: 'Start a game' }).click();
    await owner.getByText('White', { exact: true }).click();
    await owner.getByRole('button', { name: 'Open the seat' }).click();
    await expect(owner.getByRole('button', { name: 'Cancel seat' })).toBeVisible();
    await member.reload();
    await member.getByRole('button', { name: 'Take the seat' }).click();
    await expect(member.getByRole('grid', { name: /Chessboard/ })).toBeVisible();
    const game = member.url();
    await member.goto(home);
    await member.getByRole('link', { name: /Waiting on Ada/ }).click();
    await expect(member).toHaveURL(game);
    for (const [player, from, to, san] of [
      [owner, 'f2', 'f3', 'f3'],
      [member, 'e7', 'e5', 'e5'],
      [owner, 'g2', 'g4', 'g4'],
      [member, 'd8', 'h4', 'Qh4#'],
    ] as const) {
      await player.goto(home);
      await player.getByRole('region', { name: 'Your move (1)' }).getByRole('link').click();
      await expect(player).toHaveURL(game);
      await player.locator(`[data-square="${from}"]`).click();
      await player.locator(`[data-square="${to}"]`).click();
      await expect(player.getByText('Move accepted: ' + san)).toBeAttached({ timeout: 15_000 });
      console.log('Move accepted', san);
    }
    await expect(member.getByText('You won by checkmate', { exact: true })).toBeVisible();
    await expect(member.getByTestId('turn-status')).toHaveText('Game complete');
    await capture('03-checkmate');

    await owner.goto(home + '/season');
    const panel = owner.getByRole('region', { name: 'Close the Season' });
    await panel.getByRole('button', { name: 'Close Season' }).click();
    const confirm = panel.getByRole('button', { name: 'Close and finalize standings' });
    await confirm.click();
    await expect(panel.getByRole('alert')).toContainText('Scores are still pending');
    await expect(confirm).toBeEnabled();
    const pending = await db.pool.query(
      `select s.state, (select count(*)::int from season_final_standings where season_id=s.id) as frozen
         from seasons s join games g on g.season_id=s.id
         join outbox_events e on e.aggregate_id=g.id and e.topic='game.completed'
        where s.house_id=$1 and e.sent_at is null`,
      [first.houseId],
    );
    expect(pending.rows).toEqual([{ state: 'active', frozen: 0 }]);

    const clock = { now: () => new Date() };
    const scoring = createSeasonScoringConsumer({
      scoring: new PgSeasonScoringRepository(db.pool),
      ids: { generate: () => generateUuidV7() },
      events: { record: () => undefined },
      clock,
    });
    const summary = await createOutboxDispatcher({
      clock,
      repository: new PgOutboxRepository(db.pool),
      consumer: {
        consume: async (event) =>
          event.topic === GAME_COMPLETED_SCORING_TOPIC ? scoring.consume(event) : 'processed',
      },
      metrics: createDeliveryMetricStubs(),
    }).dispatchAvailable();
    expect(summary).toMatchObject({ failed: 0, retried: 0 });

    await member.goto(home);
    await member.getByRole('link', { name: 'Open the Season table' }).click();
    const table = member.getByRole('region', { name: 'Standings' });
    await expect(table.locator('[data-viewer="true"]')).toContainText('3 points');
    await expect(table.getByRole('listitem').filter({ hasText: 'Ada' })).toContainText('1 point');
    await expect(member.getByText('Season active', { exact: true })).toBeVisible();
    await expect(member.getByRole('button', { name: 'Close Season' })).toHaveCount(0);
    await expect(owner.getByRole('group', { name: 'Confirm Season close' })).toBeVisible();
    await owner.screenshot({ path: info.outputPath('owner-confirmation.png'), fullPage: true });
    await confirm.click();
    await expect(owner.getByText('Season closed · Final standings')).toBeVisible();
    await member.reload();
    await expect(member.getByText('Season closed · Final standings')).toBeVisible();
    const final = member.getByRole('region', { name: title });
    await expect(final.getByRole('listitem').filter({ hasText: 'Member' })).toContainText(
      '3 points',
    );
    await capture('04-standings');
    await member.getByRole('link', { name: 'Read the Closing Book' }).click();
    await expect(member.getByRole('heading', { level: 1 })).toHaveText('Being bound.');
    await capture('05-pending');

    execFileSync('pnpm', ['exec', 'tsx', 'e2e/support/closing-book-worker.ts'], {
      cwd: fileURLToPath(new URL('../../../apps/web/', import.meta.url)),
    });
    await member.goto(home + '/season');
    await member.getByRole('link', { name: 'Read the Closing Book' }).click();
    const book = member.getByRole('article', { name: title });
    const games = book.getByRole('region', { name: 'Every game finished' });
    await expect(games.getByRole('listitem')).toHaveCount(1);
    await expect(book.getByText('Finished first with 3 points.')).toBeVisible();
    await expect(games).toContainText('Member beat Ada by checkmate');
    await expect(games).toContainText('2 moves · correspondence');
    const saved = await db.pool.query(
      `select g.state as game, g.result, g.result_reason, s.state as season, b.state as book
       from games g join seasons s on s.id=g.season_id join closing_books b on b.season_id=s.id
       where g.id=$1 and g.house_id=$2`,
      [new URL(game).pathname.split('/').at(-1), first.houseId],
    );
    expect(saved.rows).toEqual([
      {
        game: 'completed',
        result: 'black_win',
        result_reason: 'checkmate',
        season: 'closed',
        book: 'published',
      },
    ]);
    await capture('06-book');
    expect([...external]).toEqual([]);
    console.log(
      'Confirmed member, checkmate, closed Season and published book. Browser requests stayed local.',
    );
  } finally {
    await owner.close();
    await db.close();
  }
});
