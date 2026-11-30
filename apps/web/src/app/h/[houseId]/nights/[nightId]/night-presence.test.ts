import type {
  NightPresenceCommandBody,
  NightPresenceResponse,
  RealtimeTokenResponse,
} from '@between-moves/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  startNightPresence,
  type NightPresenceBrowserWindow,
  type NightPresenceSource,
} from './night-presence';

const identity: RealtimeTokenResponse = {
  token: 't'.repeat(32),
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  clientId: '01941f29-7c00-7000-8000-000000000101',
  publicKey: 'public-key',
  channels: { night: 'n'.repeat(16), games: [] },
  presence: {
    clientId: '01941f29-7c00-7000-8000-000000000101',
    displayName: 'Ada',
    signature: 'a'.repeat(43),
  },
};

function lifecycleHarness() {
  const presenceListeners = new Set<(event: MessageEvent<string>) => void>();
  const windowListeners = new Map<'pagehide' | 'pageshow', () => void>();
  const source: NightPresenceSource = {
    addEventListener: (_type, listener) => presenceListeners.add(listener),
    removeEventListener: (_type, listener) => presenceListeners.delete(listener),
  };
  const browserWindow: NightPresenceBrowserWindow = {
    addEventListener: (type, listener) => windowListeners.set(type, listener),
    removeEventListener: (type, listener) => {
      if (windowListeners.get(type) === listener) windowListeners.delete(type);
    },
  };
  return {
    source,
    browserWindow,
    emit(data: unknown) {
      const event = new MessageEvent<string>('presence', { data: JSON.stringify(data) });
      for (const listener of presenceListeners) listener(event);
    },
    trigger(type: 'pagehide' | 'pageshow') {
      windowListeners.get(type)?.();
    },
  };
}

async function settlePresence(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('Night presence lifecycle', () => {
  it('[BM-039] applies the enter response before receiving the presence event', async () => {
    const harness = lifecycleHarness();
    const entered: NightPresenceResponse = {
      presence: [identity.presence],
      presenceCount: 1,
    };
    const left: NightPresenceResponse = { presence: [], presenceCount: 0 };
    const onPresence = vi.fn<(presence: NightPresenceResponse) => void>();
    const mintToken = vi.fn(async () => identity);
    const changePresence = vi.fn(
      async (command: NightPresenceCommandBody): Promise<NightPresenceResponse> =>
        command.kind === 'enter' ? entered : left,
    );

    const stop = startNightPresence({
      ...harness,
      mintToken,
      changePresence,
      onPresence,
    });
    await settlePresence();

    expect(onPresence).toHaveBeenCalledWith(entered);
    harness.emit({ malformed: true });
    expect(onPresence).toHaveBeenCalledTimes(1);

    stop();
    expect(changePresence).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'leave' }),
      true,
    );
  });

  it('[BM-039] leaves and re-enters around page lifecycle events', async () => {
    const harness = lifecycleHarness();
    const entered: NightPresenceResponse = {
      presence: [identity.presence],
      presenceCount: 1,
    };
    const left: NightPresenceResponse = { presence: [], presenceCount: 0 };
    const onPresence = vi.fn<(presence: NightPresenceResponse) => void>();
    const mintToken = vi.fn(async () => identity);
    const changePresence = vi.fn(
      async (command: NightPresenceCommandBody): Promise<NightPresenceResponse> =>
        command.kind === 'enter' ? entered : left,
    );
    const stop = startNightPresence({
      ...harness,
      mintToken,
      changePresence,
      onPresence,
    });
    await settlePresence();

    harness.trigger('pagehide');
    harness.trigger('pageshow');
    await settlePresence();

    expect(mintToken).toHaveBeenCalledTimes(2);
    expect(onPresence).toHaveBeenCalledTimes(2);
    expect(changePresence.mock.calls.filter(([command]) => command.kind === 'leave')).toHaveLength(
      1,
    );
    stop();
  });
});
