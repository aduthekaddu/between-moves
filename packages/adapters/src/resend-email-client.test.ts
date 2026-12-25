import { PermanentOutboxError, RetriableOutboxError } from '@between-moves/domain';
import { describe, expect, it, vi } from 'vitest';
import { ResendEmailClient } from './resend-email-client';

async function sendWith(status: number) {
  const metrics = { incrementEmailSend: vi.fn() };
  const client = new ResendEmailClient({
    apiKey: 're_test_key',
    from: 'Between Moves <hello@betweenmoves.app>',
    fetch: vi.fn(async () => new Response('{}', { status })),
    metrics,
  });
  const failure = await client
    .send({ to: 'member@example.test', subject: 'Subject', text: 'Text' }, 'event-1')
    .catch((error: unknown) => error);
  expect(metrics.incrementEmailSend.mock.calls).toEqual([['failure']]);
  return failure;
}

describe('Resend email client', () => {
  it.each([400, 401, 403, 404, 422])(
    '[BM-030] parks an email that Resend refuses with %i',
    async (status) => {
      const failure = await sendWith(status);
      expect(failure).toBeInstanceOf(PermanentOutboxError);
      expect(failure).toHaveProperty('message', `Resend email request failed (${status})`);
    },
  );

  // 409 covers a request with the same key that is still in progress.
  it.each([408, 409, 429, 500, 503])('[BM-030] retries after a %i from Resend', async (status) => {
    const failure = await sendWith(status);
    expect(failure).toBeInstanceOf(RetriableOutboxError);
    expect(failure).toHaveProperty('message', `Resend email request failed (${status})`);
  });
});
