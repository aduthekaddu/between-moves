import { z } from 'zod';
import { problemResponse } from '@/kernel/request';
import { getNightRail, nightRailStreamDependencies } from '@/modules/nights/rail';
import { nightRailStream } from '@/server/night-rail-stream';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RouteContext {
  readonly params: Promise<{ readonly houseId: string; readonly nightId: string }>;
}

const idSchema = z.string().uuid();

/** [BM-038] Cookie-authenticated Night rail event stream after the durable snapshot. */
export async function GET(request: Request, context: RouteContext): Promise<Response> {
  const { houseId, nightId } = await context.params;
  if (!idSchema.safeParse(houseId).success || !idSchema.safeParse(nightId).success) {
    return problemResponse(
      request,
      422,
      'validation_failed',
      'Validation failed',
      'House ID or Night ID is invalid.',
    );
  }
  // Taken before the snapshot read, so the stream's first event read covers the gap after it.
  const since = new Date();
  const snapshot = await getNightRail(request, houseId, nightId);
  if (snapshot === null) {
    return problemResponse(
      request,
      404,
      'not_found',
      'Rail not available',
      'This Night rail is not available.',
    );
  }

  const stream = nightRailStream(
    request.signal,
    { houseId, nightId, presence: snapshot.presence },
    nightRailStreamDependencies({ houseId, nightId, since }),
  );

  return new Response(stream, {
    headers: {
      'Cache-Control': 'private, no-store',
      'Content-Type': 'text/event-stream',
      Connection: 'keep-alive',
    },
  });
}
