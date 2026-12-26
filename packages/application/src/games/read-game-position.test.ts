import type { AuthenticatedViewer, GamePosition } from '@between-moves/domain';
import { HouseAuthorizationDeniedError } from '@between-moves/domain';
import { fakeAuthorizationContext } from '@between-moves/domain/testing';
import { describe, expect, it, vi } from 'vitest';
import { readGamePosition, readGameStatus, readHeadToHead } from './read-game-position';

const houseId = '01941f29-7c00-7000-8000-000000000201';
const gameId = '01941f29-7c00-7000-8000-000000000202';
const viewer: AuthenticatedViewer = {
  kind: 'authenticated',
  userId: '01941f29-7c00-7000-8000-000000000101',
  displayName: 'Ada',
  imageUrl: null,
};
const context = fakeAuthorizationContext({ houseId, viewerId: viewer.userId });
const position: GamePosition = {
  gameId,
  mode: 'correspondence',
  state: 'active',
  currentFen: '8/8/8/8/8/8/8/8 w - - 0 1',
  currentPly: 0,
  sideToMove: 'white',
  version: 0,
  white: { membershipId: 'white', name: 'Ada' },
  black: { membershipId: 'black', name: 'Bea' },
  viewerColor: 'white',
  canMove: true,
  moveDueAt: new Date('2026-09-10T08:00:00.000Z'),
  result: null,
  resultReason: null,
  inCheck: false,
  moves: [],
  pendingDrawOffer: null,
  drawOfferDeclined: false,
};

describe('Game position read', () => {
  it('[BM-027] [DR-MOVE-01] authorizes House content before reading the canonical position', async () => {
    const authorizeHouseAction = vi.fn(async () => context);
    const games = { readGamePosition: vi.fn(async () => position) };

    await expect(
      readGamePosition({ houseId, gameId, viewer }, { authorizeHouseAction, games }),
    ).resolves.toEqual(position);

    expect(authorizeHouseAction).toHaveBeenCalledWith(
      { kind: 'view_house_content' },
      houseId,
      viewer,
    );
    expect(games.readGamePosition).toHaveBeenCalledWith(context, gameId);
  });

  it('[BM-027] [DR-SEC-01] never reads a Game after a cross-House denial', async () => {
    const read = vi.fn(async () => position);

    await expect(
      readGamePosition(
        { houseId, gameId, viewer },
        {
          authorizeHouseAction: vi.fn(async () => {
            throw new HouseAuthorizationDeniedError('not_a_member', true);
          }),
          games: { readGamePosition: read },
        },
      ),
    ).rejects.toMatchObject({ reason: 'not_a_member', crossHouse: true });
    expect(read).not.toHaveBeenCalled();
  });

  it('[DR-SEC-01] authorizes House content before reading the status or the head-to-head', async () => {
    const status = vi.fn(async () => ({ mode: 'live', state: 'active' }) as const);
    const record = vi.fn(async () => ({ whiteWins: 1, blackWins: 0, draws: 2 }));
    const games = { readGameStatus: status, readHeadToHead: record };
    const authorizeHouseAction = vi.fn(async () => context);
    const query = { houseId, gameId, viewer };

    await expect(readGameStatus(query, { authorizeHouseAction, games })).resolves.toEqual({
      mode: 'live',
      state: 'active',
    });
    await expect(readHeadToHead(query, { authorizeHouseAction, games })).resolves.toEqual({
      whiteWins: 1,
      blackWins: 0,
      draws: 2,
    });
    expect(status).toHaveBeenCalledWith(context, gameId);
    expect(record).toHaveBeenCalledWith(context, gameId);

    const denied = {
      authorizeHouseAction: vi.fn(async () => {
        throw new HouseAuthorizationDeniedError('not_a_member', true);
      }),
      games,
    };
    await expect(readGameStatus(query, denied)).rejects.toMatchObject({ reason: 'not_a_member' });
    await expect(readHeadToHead(query, denied)).rejects.toMatchObject({ reason: 'not_a_member' });
    expect(status).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
  });
});
