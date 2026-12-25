import {
  claimFlagBodySchema,
  drawGameBodySchema,
  resignGameBodySchema,
} from '@between-moves/contracts';
import {
  AuthenticationRequiredError,
  DomainError,
  HouseAuthorizationDeniedError,
  MoveConflictError,
  type AuthenticatedViewer,
  type ClaimFlagRequest,
  type DrawGameRequest,
  type GameLifecycleResult,
  type ResignGameRequest,
} from '@between-moves/domain';
import type { MoveMetricStubs, StructuredLogger } from '@between-moves/observability';
import { z } from 'zod';
import type { CompletionRateLimit } from '../kernel/completion-rate-limit';
import { problemResponse as problem, readJsonBody, readRequestId } from '../kernel/request';
import {
  recordGameCompleted,
  recordGameCompletionRejected,
  type GameCompletionObservation,
} from './game-completion-observability';

const MAXIMUM_BODY_BYTES = 1_024;
const identifierSchema = z.string().uuid();

export interface GameCompletionHandlerDependencies {
  readonly expectedOrigin: string;
  readonly requireViewer: (request: Request) => Promise<AuthenticatedViewer>;
  readonly limitCompletion: CompletionRateLimit;
  readonly resignGame: (request: ResignGameRequest) => Promise<GameLifecycleResult>;
  readonly handleDraw: (request: DrawGameRequest) => Promise<GameLifecycleResult>;
  readonly claimFlag: (request: ClaimFlagRequest) => Promise<GameLifecycleResult>;
  readonly logger: StructuredLogger;
  readonly metrics: Pick<MoveMetricStubs, 'incrementLiveFlagFall'>;
  readonly clock: { now(): Date };
}

function validationProblem(request: Request, detail = 'Game command is invalid.'): Response {
  return problem(request, 422, 'validation_failed', 'Validation failed', detail);
}

function commandError(request: Request, error: unknown): Response | null {
  if (error instanceof MoveConflictError) {
    return problem(request, 409, 'move_conflict', 'Game conflict', error.message, {
      meta: {
        version: error.current.version,
        currentPly: error.current.currentPly,
        fen: error.current.fen,
      },
    });
  }
  if (
    error instanceof HouseAuthorizationDeniedError ||
    (error instanceof DomainError && error.code === 'authorization_denied')
  ) {
    return problem(
      request,
      403,
      'forbidden',
      'Forbidden',
      'Only a seated Member can change this Game result.',
    );
  }
  if (!(error instanceof DomainError)) return null;
  if (error.code === 'not_found') {
    return problem(request, 404, 'not_found', 'Not found', 'The Game is unavailable.');
  }
  if (error.code === 'conflict') {
    return problem(request, 409, 'game_conflict', 'Game conflict', error.message);
  }
  return null;
}

function response(result: GameLifecycleResult): Response {
  return Response.json(
    {
      state: result.state,
      result: result.result,
      resultReason: result.resultReason,
      completedAt: result.completedAt?.toISOString() ?? null,
      pendingDrawOffer: result.pendingDrawOffer,
    },
    { status: 200, headers: { 'Cache-Control': 'private, no-store' } },
  );
}

async function authorizeRequest(
  request: Request,
  houseId: string,
  gameId: string,
  dependencies: GameCompletionHandlerDependencies,
): Promise<{ viewer: AuthenticatedViewer } | Response> {
  if (request.headers.get('origin') !== dependencies.expectedOrigin) {
    return problem(
      request,
      403,
      'origin_rejected',
      'Origin rejected',
      'Request origin is not allowed.',
    );
  }
  if (!identifierSchema.safeParse(houseId).success || !identifierSchema.safeParse(gameId).success) {
    return validationProblem(request, 'Game route is invalid.');
  }
  try {
    return { viewer: await dependencies.requireViewer(request) };
  } catch (error) {
    if (!(error instanceof AuthenticationRequiredError)) throw error;
    return problem(
      request,
      401,
      'unauthenticated',
      'Authentication required',
      'Sign in to continue.',
    );
  }
}

async function body(request: Request): Promise<unknown | Response> {
  const parsed = await readJsonBody(request, MAXIMUM_BODY_BYTES);
  if (parsed.kind === 'too_large') {
    return problem(
      request,
      413,
      'payload_too_large',
      'Payload too large',
      'Game command is too large.',
    );
  }
  return parsed.kind === 'invalid' ? validationProblem(request) : parsed.value;
}

interface CommandScope {
  readonly houseId: string;
  readonly gameId: string;
  readonly viewer: AuthenticatedViewer;
}

function createCompletionHandler<Body extends { readonly clientCommandId: string }>(
  dependencies: GameCompletionHandlerDependencies,
  source: GameCompletionObservation['source'],
  schema: z.ZodType<Body>,
  complete: (command: Body & CommandScope) => Promise<GameLifecycleResult>,
) {
  return async (request: Request, houseId: string, gameId: string): Promise<Response> => {
    const startedAt = dependencies.clock.now();
    const authorized = await authorizeRequest(request, houseId, gameId, dependencies);
    if (authorized instanceof Response) return authorized;
    // [BM-051:AC-2] Over the threshold: a fixed 429 problem with Retry-After, no account data.
    const rateLimit = await dependencies.limitCompletion(request, authorized.viewer.userId);
    if (!rateLimit.allowed) {
      return problem(request, 429, 'rate_limited', 'Too many Game commands', 'Try again shortly.', {
        headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      });
    }
    const requestBody = await body(request);
    if (requestBody instanceof Response) return requestBody;
    const parsed = schema.safeParse(requestBody);
    if (!parsed.success) return validationProblem(request);
    const { viewer } = authorized;
    const observation: GameCompletionObservation = {
      requestId: readRequestId(request),
      viewer,
      houseId,
      gameId,
      commandId: parsed.data.clientCommandId,
      source,
      startedAt,
    };
    try {
      const result = await complete({ ...parsed.data, houseId, gameId, viewer });
      if (result.completedNow && result.resultReason === 'flag') {
        dependencies.metrics.incrementLiveFlagFall();
      }
      recordGameCompleted(dependencies, observation, result);
      return response(result);
    } catch (error) {
      const failure = commandError(request, error);
      if (failure !== null && error instanceof DomainError) {
        recordGameCompletionRejected(dependencies, observation, error);
        return failure;
      }
      throw error;
    }
  };
}

/** [BM-028] House-scoped resignation boundary. */
export function createResignGameHandler(dependencies: GameCompletionHandlerDependencies) {
  return createCompletionHandler(
    dependencies,
    'resign',
    resignGameBodySchema,
    dependencies.resignGame,
  );
}

/** [BM-028] [DR-DRAW-01/02] House-scoped draw offer/acceptance boundary. */
export function createDrawGameHandler(dependencies: GameCompletionHandlerDependencies) {
  return createCompletionHandler(dependencies, 'draw', drawGameBodySchema, dependencies.handleDraw);
}

/** [BM-041] House-scoped boundary for claiming a flag. */
export function createClaimFlagHandler(dependencies: GameCompletionHandlerDependencies) {
  return createCompletionHandler(dependencies, 'flag', claimFlagBodySchema, dependencies.claimFlag);
}
