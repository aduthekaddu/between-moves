import { schedules } from '@trigger.dev/sdk/v3';
import { runAnalysisWorker } from '../composition';

export const scheduledAnalysisWorkerTask = schedules.task({
  id: 'analysis-worker-schedule',
  cron: '* * * * *',
  queue: { name: 'analysis-worker', concurrencyLimit: 1 },
  retry: { maxAttempts: 1 },
  run: async () => {
    await runAnalysisWorker();
  },
});
