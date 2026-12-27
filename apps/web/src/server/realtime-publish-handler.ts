import {
  verifyRealtimePublishSignature,
  type RealtimePublishEnvelope,
} from '@between-moves/adapters';
import { realtimePublishEnvelopeSchema } from '@between-moves/contracts';
import { nightOfRealtimeEvent, type RealtimeEventScope } from '@between-moves/db';
import type { Pool } from 'pg';
import { getConfig } from '../config';
import { getDatabase } from './database';
import { getRealtimeNightFanout, type RealtimeNightFanout } from './realtime-fanout';

async function readBody(request: Request): Promise<string | null> {
  try {
    return await request.text();
  } catch {
    return null;
  }
}

/** The envelope's scope fields, or `null` when it carries none the rail rule can read. */
function scopeOf(envelope: RealtimePublishEnvelope): RealtimeEventScope | null {
  const { aggregateId, houseId, nightId } = envelope.data;
  if (typeof aggregateId !== 'string' || typeof houseId !== 'string') return null;
  return {
    topic: envelope.name,
    aggregateId,
    houseId,
    payloadNightId: typeof nightId === 'string' ? nightId : null,
  };
}

export interface RealtimePublishHandlerDependencies {
  readonly serverKey: string;
  readonly database: Pool;
  readonly fanout: RealtimeNightFanout;
}

function productionDependencies(): RealtimePublishHandlerDependencies {
  return {
    serverKey: getConfig().realtimeServerKey,
    database: getDatabase().pool,
    fanout: getRealtimeNightFanout(),
  };
}

/** [BM-038] Internal signed publish seam from the outbox worker onto Night subscribers. */
export async function handleRealtimePublish(
  request: Request,
  dependencies: RealtimePublishHandlerDependencies = productionDependencies(),
): Promise<Response> {
  const body = await readBody(request);
  const signature = request.headers.get('x-realtime-signature');
  if (body === null || signature === null) {
    return new Response(null, { status: 401 });
  }
  if (!verifyRealtimePublishSignature(dependencies.serverKey, body, signature)) {
    return new Response(null, { status: 401 });
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(body) as unknown;
  } catch {
    return new Response(null, { status: 422 });
  }
  const parsed = realtimePublishEnvelopeSchema.safeParse(parsedBody);
  if (!parsed.success) {
    return new Response(null, { status: 422 });
  }
  const event = scopeOf(parsed.data);
  const scope = event === null ? null : await nightOfRealtimeEvent(dependencies.database, event);
  if (scope === null) {
    return new Response(null, { status: 204 });
  }
  const result = dependencies.fanout.publish(scope.nightId, parsed.data);
  return new Response(null, { status: result === 'duplicate' ? 409 : 204 });
}
