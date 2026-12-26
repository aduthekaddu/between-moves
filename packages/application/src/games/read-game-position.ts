import type {
  AuthorizationContext,
  GamePosition,
  GamePositionReadRepository,
  GameStatus,
  HeadToHead,
  ReadGamePositionDependencies,
  ReadGamePositionQuery,
} from '@between-moves/domain';

function authorize<Read extends keyof GamePositionReadRepository>(
  query: ReadGamePositionQuery,
  dependencies: ReadGamePositionDependencies<Read>,
): Promise<AuthorizationContext> {
  return dependencies.authorizeHouseAction(
    { kind: 'view_house_content' },
    query.houseId,
    query.viewer,
  );
}

export async function readGamePosition(
  query: ReadGamePositionQuery,
  dependencies: ReadGamePositionDependencies,
): Promise<GamePosition | null> {
  return dependencies.games.readGamePosition(await authorize(query, dependencies), query.gameId);
}

/** Mode and state only, for callers that never show the board. */
export async function readGameStatus(
  query: ReadGamePositionQuery,
  dependencies: ReadGamePositionDependencies<'readGameStatus'>,
): Promise<GameStatus | null> {
  return dependencies.games.readGameStatus(await authorize(query, dependencies), query.gameId);
}

export async function readHeadToHead(
  query: ReadGamePositionQuery,
  dependencies: ReadGamePositionDependencies<'readHeadToHead'>,
): Promise<HeadToHead | null> {
  return dependencies.games.readHeadToHead(await authorize(query, dependencies), query.gameId);
}
