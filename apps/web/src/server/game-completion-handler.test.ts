import {
  AuthenticationRequiredError,
  AuthorizationDeniedError,
  DomainError,
  MoveConflictError,
  type AuthenticatedViewer,
} from '@between-moves/domain';
import type { StructuredLogger } from '@between-moves/observability';
import { describe, expect, it, vi } from 'vitest';
import { createCompletionRateLimit } from '../kernel/completion-rate-limit';
import { InMemoryRateLimiter } from '../kernel/rate-limit';
import {
  createClaimFlagHandler,
  createDrawGameHandler,
  createResignGameHandler,
  type GameCompletionHandlerDependencies,
} from './game-completion-handler';

const houseId = '01941f29-7c00-7000-8000-000000000201';
const gameId = '01941f29-7c00-7000-8000-000000000301';
const clientCommandId = '01941f29-7c00-7000-8000-000000000401';
const completedAt = new Date('2026-09-10T08:00:00.000Z');
const viewer: AuthenticatedViewer = {
  kind: 'authenticated',
  userId: '01941f29-7c00-7000-8000-000000000101',
  displayName: 'Ada',
  imageUrl: null,
};

function request(
  path: 'resign' | 'draw' | 'flag',
  body: unknown,
  origin = 'https://app.example.test',
) {
  return new Request(`https://app.example.test/api/houses/${houseId}/games/${gameId}/${path}`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-request-id': 'bm-028-request' },
    body: JSON.stringify(body),
  });
}

function dependencies(
  overrides: Partial<GameCompletionHandlerDependencies> = {},
): GameCompletionHandlerDependencies {
  return {
    expectedOrigin: 'https://app.example.test',
    requireViewer: vi.fn(async () => viewer),
    limitCompletion: vi.fn(async () => ({ allowed: true, retryAfterSeconds: 0 })),
    resignGame: vi.fn(async () => ({
      gameId,
      houseId,
      state: 'completed' as const,
      result: 'black_win' as const,
      resultReason: 'resign' as const,
      completedAt,
      pendingDrawOffer: null,
      completedNow: true,
      replayed: false,
    })),
    handleDraw: vi.fn(async () => ({
      gameId,
      houseId,
      state: 'active' as const,
      result: null,
      resultReason: null,
      completedAt: null,
      pendingDrawOffer: { offeringMembershipId: 'membership-id', ply: 4 },
      completedNow: false,
      replayed: false,
    })),
    claimFlag: vi.fn(async () => ({
      gameId,
      houseId,
      state: 'completed' as const,
      result: 'white_win' as const,
      resultReason: 'flag' as const,
      completedAt,
      pendingDrawOffer: null,
      completedNow: true,
      replayed: false,
    })),
    logger: { log: vi.fn() } satisfies StructuredLogger,
    metrics: { incrementLiveFlagFall: vi.fn() },
    clock: { now: vi.fn(() => completedAt) },
    ...overrides,
  };
}

describe('BM-028 Game completion HTTP boundaries', () => {
  it.each([
    ['resign', createResignGameHandler, 'resignGame', { clientCommandId }],
    ['draw', createDrawGameHandler, 'handleDraw', { clientCommandId, action: 'offer' }],
    ['flag', createClaimFlagHandler, 'claimFlag', { clientCommandId }],
  ] as const)(
    '[BM-051:AC-2] %s stops at the shared limit before it reaches the Game',
    async (path, create, command, body) => {
      const deps = dependencies({
        limitCompletion: vi.fn(async () => ({ allowed: false, retryAfterSeconds: 17 })),
      });
      const response = await create(deps)(request(path, body), houseId, gameId);

      expect(response.status).toBe(429);
      expect(response.headers.get('retry-after')).toBe('17');
      const payload: unknown = await response.json();
      expect(payload).toEqual({
        type: 'https://betweenmoves.app/problems/rate_limited',
        title: 'Too many Game commands',
        status: 429,
        code: 'rate_limited',
        detail: 'Try again shortly.',
        instance: `/api/houses/${houseId}/games/${gameId}/${path}`,
      });
      expect(JSON.stringify(payload)).not.toContain(viewer.userId);
      expect(deps.limitCompletion).toHaveBeenCalledExactlyOnceWith(
        expect.any(Request),
        viewer.userId,
      );
      expect(deps[command]).not.toHaveBeenCalled();
    },
  );

  it('[BM-051:AC-2] answers Game completion 61 across resign, draw, and flag with a non-disclosing 429 and Retry-After', async () => {
    const deps = dependencies({
      limitCompletion: createCompletionRateLimit({
        primary: new InMemoryRateLimiter(),
        fallback: new InMemoryRateLimiter(),
        incrementRateLimitHit: vi.fn(),
        onStoreError: vi.fn(),
      }),
    });
    const resign = createResignGameHandler(deps);
    const draw = createDrawGameHandler(deps);
    const flag = createClaimFlagHandler(deps);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      expect((await resign(request('resign', { clientCommandId }), houseId, gameId)).status).toBe(
        200,
      );
      expect(
        (await draw(request('draw', { clientCommandId, action: 'offer' }), houseId, gameId)).status,
      ).toBe(200);
      expect((await flag(request('flag', { clientCommandId }), houseId, gameId)).status).toBe(200);
    }

    const limited = await flag(request('flag', { clientCommandId }), houseId, gameId);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    const payload: unknown = await limited.json();
    expect(payload).toEqual({
      type: 'https://betweenmoves.app/problems/rate_limited',
      title: 'Too many Game commands',
      status: 429,
      code: 'rate_limited',
      detail: 'Try again shortly.',
      instance: `/api/houses/${houseId}/games/${gameId}/flag`,
    });
    expect(JSON.stringify(payload)).not.toContain(viewer.userId);
    expect(deps.claimFlag).toHaveBeenCalledTimes(20);
  });

  it('[BM-028] returns a resignation result and logs game.completed without Member details', async () => {
    const deps = dependencies();
    const response = await createResignGameHandler(deps)(
      request('resign', { clientCommandId }),
      houseId,
      gameId,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      state: 'completed',
      result: 'black_win',
      resultReason: 'resign',
      completedAt: completedAt.toISOString(),
    });
    expect(deps.resignGame).toHaveBeenCalledWith({ houseId, gameId, clientCommandId, viewer });
    expect(deps.logger.log).toHaveBeenCalledWith({
      level: 'info',
      requestId: 'bm-028-request',
      actorId: viewer.userId,
      houseId,
      gameId,
      commandId: clientCommandId,
      event: 'game.completed',
      outcome: 'success',
      durationMs: 0,
      data: { source: 'resign', result: 'black_win', resultReason: 'resign' },
    });
  });

  it('[BM-041] ends the Game on a claimed flag and refuses a claim that comes too early', async () => {
    const claim = (deps: GameCompletionHandlerDependencies) =>
      createClaimFlagHandler(deps)(request('flag', { clientCommandId }), houseId, gameId);
    const deps = dependencies();
    const accepted = await claim(deps);
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject({
      result: 'white_win',
      resultReason: 'flag',
    });
    expect(deps.claimFlag).toHaveBeenCalledWith({ houseId, gameId, clientCommandId, viewer });

    const refused = await claim(
      dependencies({
        claimFlag: vi.fn(async () => {
          throw new DomainError('conflict', 'The clock still has time');
        }),
      }),
    );
    expect(refused.status).toBe(409);
  });

  it('[BM-041] counts a claimed flag once, when the claim ends the Game', async () => {
    const claim = (deps: GameCompletionHandlerDependencies) =>
      createClaimFlagHandler(deps)(request('flag', { clientCommandId }), houseId, gameId);
    const deps = dependencies();
    await claim(deps);
    expect(deps.metrics.incrementLiveFlagFall).toHaveBeenCalledOnce();

    const ended = await deps.claimFlag({ houseId, gameId, clientCommandId, viewer });
    const replayed = dependencies({
      claimFlag: vi.fn(async () => ({ ...ended, completedNow: false, replayed: true })),
    });
    expect((await claim(replayed)).status).toBe(200);
    expect(replayed.metrics.incrementLiveFlagFall).not.toHaveBeenCalled();

    const resigned = dependencies();
    await createResignGameHandler(resigned)(
      request('resign', { clientCommandId }),
      houseId,
      gameId,
    );
    expect(resigned.metrics.incrementLiveFlagFall).not.toHaveBeenCalled();
  });

  it('[BM-041] still returns the ended Game when the flag count fails', async () => {
    const deps = dependencies({
      metrics: {
        incrementLiveFlagFall: vi.fn(() => {
          throw new Error('metrics are down');
        }),
      },
    });
    const response = await createClaimFlagHandler(deps)(
      request('flag', { clientCommandId }),
      houseId,
      gameId,
    );
    expect(response.status).toBe(200);
    expect(deps.logger.log).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'game.completed' }),
    );
  });

  it('[BM-028] submits draw offers and returns the canonical pending offer', async () => {
    const deps = dependencies();
    const response = await createDrawGameHandler(deps)(
      request('draw', { action: 'offer', clientCommandId }),
      houseId,
      gameId,
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      state: 'active',
      result: null,
      pendingDrawOffer: { offeringMembershipId: 'membership-id', ply: 4 },
    });
    expect(deps.handleDraw).toHaveBeenCalledWith({
      houseId,
      gameId,
      action: 'offer',
      clientCommandId,
      viewer,
    });
    expect(deps.logger.log).not.toHaveBeenCalled();
  });

  it('[BM-028] [DR-DRAW-02] passes a decline through the draw boundary', async () => {
    const deps = dependencies();
    const response = await createDrawGameHandler(deps)(
      request('draw', { action: 'decline', clientCommandId }),
      houseId,
      gameId,
    );

    expect(response.status).toBe(200);
    expect(deps.handleDraw).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'decline', clientCommandId }),
    );
  });

  it('[BM-028] maps and observes non-seated denial and cleared draw offers safely', async () => {
    const denied = dependencies({
      resignGame: vi.fn(async () => {
        throw new AuthorizationDeniedError();
      }),
    });
    const cleared = dependencies({
      handleDraw: vi.fn(async () => {
        throw new MoveConflictError({ version: 4, currentPly: 4, fen: 'canonical-fen' });
      }),
    });

    const deniedResponse = await createResignGameHandler(denied)(
      request('resign', { clientCommandId }),
      houseId,
      gameId,
    );
    const clearedResponse = await createDrawGameHandler(cleared)(
      request('draw', { action: 'accept', clientCommandId }),
      houseId,
      gameId,
    );

    expect(deniedResponse.status).toBe(403);
    expect(clearedResponse.status).toBe(409);
    await expect(clearedResponse.json()).resolves.toMatchObject({ code: 'move_conflict' });
    expect(denied.logger.log).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'game.completion-rejected',
        outcome: 'rejected',
        data: { source: 'resign', code: 'authorization_denied' },
      }),
    );
  });

  it.each(['resign', 'offer', 'accept', 'decline'])(
    'returns a Game conflict for %s on an inactive Game',
    async (action) => {
      const inactive = async () => {
        throw new DomainError('conflict', 'Game is not active');
      };
      const deps = dependencies({ resignGame: inactive, handleDraw: inactive });
      const response =
        action === 'resign'
          ? await createResignGameHandler(deps)(
              request('resign', { clientCommandId }),
              houseId,
              gameId,
            )
          : await createDrawGameHandler(deps)(
              request('draw', { action, clientCommandId }),
              houseId,
              gameId,
            );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ code: 'game_conflict' });
    },
  );

  it('[BM-028] rejects bad origins, anonymous viewers, routes, and bodies', async () => {
    const deps = dependencies();
    const anonymous = dependencies({
      requireViewer: vi.fn(async () => {
        throw new AuthenticationRequiredError();
      }),
    });

    expect(
      (
        await createResignGameHandler(deps)(
          request('resign', { clientCommandId }, 'https://evil.example.test'),
          houseId,
          gameId,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await createResignGameHandler(anonymous)(
          request('resign', { clientCommandId }),
          houseId,
          gameId,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await createDrawGameHandler(deps)(
          request('draw', { action: 'withdraw', clientCommandId }),
          houseId,
          gameId,
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await createResignGameHandler(deps)(
          request('resign', { clientCommandId }),
          'bad-house',
          gameId,
        )
      ).status,
    ).toBe(422);
  });
});
