import { signAnalysisCallback } from '@between-moves/adapters';
import type { AnalysisSubmission } from '@between-moves/application';

export function createAnalysisJobSubmitter(options: {
  engineUrl: URL;
  callbackUrl: URL;
  secret: string;
  fetch: typeof fetch;
}): (job: AnalysisSubmission) => Promise<void> {
  return async (job) => {
    const body = JSON.stringify({
      jobId: job.id,
      gameId: job.gameId,
      engineVersion: job.engineVersion,
      leaseToken: job.leaseToken,
      callbackUrl: options.callbackUrl.toString(),
    });
    const response = await options.fetch(options.engineUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-analysis-signature': signAnalysisCallback(options.secret, body),
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status !== 202) throw new Error('EngineRejectedRequest');
  };
}
