import {
  PermanentOutboxError,
  RetriableOutboxError,
  type EmailMetrics,
} from '@between-moves/domain';

const RESEND_REQUEST_TIMEOUT_MS = 30_000;

/** Client errors a retry can fix: a timeout, the same key still in progress, and a rate limit. */
const RETRIABLE_CLIENT_ERRORS: ReadonlySet<number> = new Set([408, 409, 429]);

function refusal(status: number): PermanentOutboxError | RetriableOutboxError {
  const message = `Resend email request failed (${status})`;
  const permanent = status >= 400 && status < 500 && !RETRIABLE_CLIENT_ERRORS.has(status);
  return permanent ? new PermanentOutboxError(message) : new RetriableOutboxError(message);
}

/**
 * Resend already sent an email for this key, with another text. An earlier attempt sent it and lost
 * the answer, and the text changed since, such as the hours left in a Nudge.
 */
async function alreadySent(response: Response): Promise<boolean> {
  if (response.status !== 409) return false;
  const problem: unknown = await response.json().catch(() => null);
  return (
    problem !== null &&
    typeof problem === 'object' &&
    (problem as Record<string, unknown>).name === 'invalid_idempotent_request'
  );
}

export interface ResendEmailClientOptions {
  readonly apiKey: string;
  readonly from: string;
  readonly fetch?: typeof fetch;
  readonly metrics: EmailMetrics;
}

export interface ResendEmailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

/** Fixed-origin Resend request seam; bodies and addresses are never logged. */
export class ResendEmailClient {
  private readonly request: typeof fetch;

  constructor(private readonly options: ResendEmailClientOptions) {
    this.request = options.fetch ?? globalThis.fetch;
  }

  async send(message: ResendEmailMessage, idempotencyKey: string): Promise<'sent' | 'duplicate'> {
    try {
      const response = await this.request('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.apiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({
          from: this.options.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
        }),
        signal: AbortSignal.timeout(RESEND_REQUEST_TIMEOUT_MS),
      });
      if (await alreadySent(response)) {
        this.options.metrics.incrementEmailSend('success');
        return 'duplicate';
      }
      if (!response.ok) throw refusal(response.status);
      const payload: unknown = await response.json();
      const providerId =
        payload && typeof payload === 'object' ? (payload as Record<string, unknown>).id : null;
      if (typeof providerId !== 'string' || providerId.length === 0 || providerId.length > 256) {
        throw new RetriableOutboxError('Invalid Resend email response');
      }
      this.options.metrics.incrementEmailSend('success');
      return 'sent';
    } catch (error) {
      this.options.metrics.incrementEmailSend('failure');
      if (error instanceof PermanentOutboxError || error instanceof RetriableOutboxError) {
        throw error;
      }
      throw new RetriableOutboxError('Resend email request failed', { cause: error });
    }
  }
}
