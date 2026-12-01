import { Process, Processor } from '@nestjs/bull';
import { Logger } from '@nestjs/common';
import { Job } from 'bull';

import { RUN_CALLBACK_JOB, RUN_CALLBACK_QUEUE, RunCallbackJobData } from './run-callback.queue';
import { RunCallbackService } from './run-callback.service';

/** Thrown for an attempt worth another, so the queue makes it after its backoff. */
export class CallbackRetry extends Error {}

/**
 * Posts the run callbacks RunCallbackService queued: one POST per job
 * attempt (RunCallbackService.attemptQueued). An answer worth another try
 * fails the attempt, and Bull holds the job delayed in Redis for the next
 * wait in CALLBACK_RETRY_DELAYS_MS (the queue's backoff,
 * runCallbackQueueOptions); whichever worker is up when it is due makes
 * it. A final answer completes the job, so it is never tried again.
 */
@Processor(RUN_CALLBACK_QUEUE)
export class RunCallbackProcessor {
  private readonly logger = new Logger(RunCallbackProcessor.name);

  constructor(private readonly callbacks: RunCallbackService) {}

  @Process({ name: RUN_CALLBACK_JOB, concurrency: 5 })
  async deliver(job: Job<RunCallbackJobData>): Promise<void> {
    const attempt = job.attemptsMade + 1;
    const attempts = job.opts.attempts ?? 1;
    const result = await this.callbacks.attemptQueued(job.data, attempt, attempts);
    if (result === 'retry') {
      this.logger.debug(`Callback for ${job.data.kind} ${job.data.id}: attempt ${attempt} of ${attempts} will be tried again`);
      // No URL here: Bull keeps the message as the job's failedReason.
      throw new CallbackRetry(`callback attempt ${attempt} of ${attempts} for ${job.data.kind} ${job.data.id} is worth another`);
    }
  }
}
