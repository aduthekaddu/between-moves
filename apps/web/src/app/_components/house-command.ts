import { generateClientCommandId } from '../h/[houseId]/games/[gameId]/client-command-id';

export interface CommandOutcome {
  readonly ok: boolean;
  readonly status: number;
  /** Parsed JSON body, or `null` for empty and non-JSON responses. */
  readonly body: unknown;
  /** Parsed `Retry-After` delay in seconds when the server sends one. */
  readonly retryAfterSeconds?: number;
}

function parseRetryAfterSeconds(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - Date.now()) / 1_000));
}

/** A fresh key for commands that accept `Idempotency-Key`, so a retried click never doubles up. */
export function newIdempotencyKey(): string {
  return generateClientCommandId();
}

/** The `detail` of a problem response, when the server sent one worth showing. */
export function problemDetail(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || !('detail' in body)) return null;
  return typeof body.detail === 'string' && body.detail.trim() !== '' ? body.detail : null;
}

/**
 * POST one House command to a same-origin route. The browser adds the Origin header the
 * command handlers check; network failures surface as status 0 so callers can offer a retry.
 */
export async function postHouseCommand(
  url: string,
  options: {
    readonly body?: unknown;
    readonly idempotencyKey?: string;
    readonly signal?: AbortSignal;
  } = {},
): Promise<CommandOutcome> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.idempotencyKey !== undefined) headers['Idempotency-Key'] = options.idempotencyKey;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const text = await response.text();
    let body: unknown = null;
    if (text !== '') {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = null;
      }
    }
    const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get('retry-after'));
    return {
      ok: response.ok,
      status: response.status,
      body,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

/**
 * POST a command that creates something. A retry of the same details sends the same key, so it
 * finds the first result instead of creating a second one. Other details get their own key.
 * `unsettledKeys` belongs to the form and holds the key of each request without a final answer.
 */
export async function postCreateCommand(
  unsettledKeys: Map<string, string>,
  url: string,
  body: unknown,
): Promise<CommandOutcome> {
  const details = JSON.stringify(body);
  const idempotencyKey = unsettledKeys.get(details) ?? newIdempotencyKey();
  unsettledKeys.set(details, idempotencyKey);
  const outcome = await postHouseCommand(url, { body, idempotencyKey });
  // The server looks the key up only after sign-in, the rate limit and the role check, so any
  // other answer leaves open whether an earlier try with this key created something.
  if (outcome.ok || outcome.status === 409) unsettledKeys.delete(details);
  return outcome;
}
