import { JobOptions, QueueOptions } from 'bull';

import { CALLBACK_RETRY_DELAYS_MS } from './agent-webhook.service';

/**
 * The queue a finished run's callback rides on (run-callback.service.ts
 * enqueues, run-callback.processor.ts posts). Each job attempt is one
 * POST; the waits between them are the queue's, held in Redis, so a
 * worker that stops between attempts leaves the rest to whichever worker
 * comes up next instead of dropping them with its timers.
 */
export const RUN_CALLBACK_QUEUE = 'run-callback';
export const RUN_CALLBACK_JOB = 'deliver';
/** The custom backoff strategy the queue is registered with (runCallbackQueueOptions). */
export const RUN_CALLBACK_BACKOFF = 'run-callback';

export type RunCallbackKind = 'run' | 'execution';

/**
 * A job holds which run it is for and nothing else: the callback URL
 * carries the receiver's secret token, so it is read from the row when
 * the job runs (the column is select:false), never stored in Redis.
 */
export interface RunCallbackJobData {
  kind: RunCallbackKind;
  id: string;
}

/** One job per run, so a second enqueue of the same run is a no-op. */
export function runCallbackJobId(kind: RunCallbackKind, id: string): string {
  return `callback:${kind}:${id}`;
}

/**
 * The wait before the next attempt, after `attemptsMade` failed ones:
 * CALLBACK_RETRY_DELAYS_MS in order, then -1 (Bull: stop retrying).
 */
export function runCallbackBackoff(delays: number[] = CALLBACK_RETRY_DELAYS_MS): (attemptsMade: number) => number {
  return (attemptsMade: number) => (attemptsMade >= 1 && attemptsMade <= delays.length ? delays[attemptsMade - 1] : -1);
}

/** How the queue is registered: the backoff the jobs name lives on the queue (Bull looks it up there). */
export function runCallbackQueueOptions(delays: number[] = CALLBACK_RETRY_DELAYS_MS): Pick<QueueOptions, 'settings'> {
  return { settings: { backoffStrategies: { [RUN_CALLBACK_BACKOFF]: runCallbackBackoff(delays) } } };
}

/** The first attempt and one after each delay; kept bounded either way. */
export function runCallbackJobOptions(kind: RunCallbackKind, id: string, delays: number[] = CALLBACK_RETRY_DELAYS_MS): JobOptions {
  return {
    jobId: runCallbackJobId(kind, id),
    attempts: delays.length + 1,
    backoff: { type: RUN_CALLBACK_BACKOFF },
    removeOnComplete: 100,
    removeOnFail: 100,
  };
}
