import { PermanentOutboxError, RetriableOutboxError } from '@between-moves/domain';
import { describe, expect, it } from 'vitest';
import { AesGcmInvitationEmailDeliveryCodec } from './invitation-email';
import { AesGcmMagicLinkDeliveryCodec } from './magic-link-delivery-codec';
import { AesGcmDeliveryCodec } from './sealed-delivery-codec';

const secret = 'test-sealing-secret-at-least-32-characters';
const other = new AesGcmDeliveryCodec<unknown>(secret, (value) => value);
const codecs = {
  'magic-link': new AesGcmMagicLinkDeliveryCodec(secret),
  Invitation: new AesGcmInvitationEmailDeliveryCodec(secret),
};

describe.each(Object.entries(codecs))('sealed %s payload', (_name, codec) => {
  it.each([
    ['is too short', async () => 'short'],
    ['holds no message', () => other.seal(null)],
    ['has no address', () => other.seal({ email: 'member' })],
    [
      'has a link that is not a URL',
      () => other.seal({ email: 'a@b.test', signInUrl: 'nowhere', invitationUrl: 'nowhere' }),
    ],
  ])('[BM-030] is parked, without its content in the error, when it %s', async (_case, seal) => {
    const failure = await codec.open(await seal()).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PermanentOutboxError);
    expect(failure).toHaveProperty('message', 'Invalid sealed delivery payload');
    expect(failure).not.toHaveProperty('cause');
  });

  it('[BM-030] is tried again, without its content in the error, when the key does not open it', async () => {
    const rotated = new AesGcmDeliveryCodec<unknown>(`next-${secret}`, (value) => value);
    const sealed = await rotated.seal({ email: 'member@example.test' });
    const failure = await codec.open(sealed).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RetriableOutboxError);
    expect(failure).toHaveProperty('message', 'Sealed delivery payload did not open');
    expect(failure).not.toHaveProperty('cause');
  });
});
