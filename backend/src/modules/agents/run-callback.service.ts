import { HttpException, HttpStatus, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bull';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bull';
import { In, IsNull, Repository } from 'typeorm';

import { AgentExecution, AgentExecutionStatus } from '../../entities/agent-execution.entity';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { validateUrl } from '../../common/security/url-validator';
import { AgentWebhookService, CallbackOutcome, MAX_ERROR_BYTES, MAX_OUTPUT_BYTES } from './agent-webhook.service';
import { RUN_CALLBACK_JOB, RUN_CALLBACK_QUEUE, RunCallbackJobData, RunCallbackKind, runCallbackJobOptions } from './run-callback.queue';
import { RunWritten, claimDelivery, mergeMetadata, onRunWritten, writeRun } from './run-event-writer';

/** The statuses a run ends in; the callback goes when a run reaches one. */
const RUN_DONE: string[] = [AgentRunStatus.COMPLETED, AgentRunStatus.FAILED, AgentRunStatus.CANCELLED, AgentRunStatus.TIMEOUT];
const EXECUTION_DONE: string[] = [
  AgentExecutionStatus.COMPLETED,
  AgentExecutionStatus.FAILED,
  AgentExecutionStatus.CANCELLED,
  AgentExecutionStatus.TIMEOUT,
];

/**
 * What a run's callback URL receives: the result the n8n node returns
 * for a run (packages/n8n-nodes-almyty, mapRun), with every field present.
 * `cost` is in US dollars and `durationMs` in milliseconds, null when
 * nothing was recorded; `output` is the answer as text; `error` is the
 * run's own message when it did not complete.
 */
export interface RunCallbackBody {
  runId: string;
  agentId: string;
  status: string;
  output: string | null;
  cost: number | null;
  durationMs: number | null;
  error: string | null;
  runUrl: string | null;
}

type FinishedRow = Pick<AgentRun, 'id' | 'agentId' | 'status' | 'output' | 'error' | 'totalCost' | 'executionTime'>;

/** The answer as text, read the way the n8n node reads it (outputText). */
export function callbackOutputText(output: unknown): string | null {
  if (output == null) return null;
  if (typeof output === 'string') return output;
  if (typeof output === 'object') {
    const fields = output as Record<string, unknown>;
    for (const key of ['text', 'content', 'message', 'output', 'result']) {
      if (typeof fields[key] === 'string') return fields[key] as string;
    }
  }
  try {
    return JSON.stringify(output);
  } catch {
    return null;
  }
}

/** A number the run recorded, or null: 0 is what a run holds when nothing was recorded. */
function reported(value: unknown): number | null {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
}

function bounded(text: string | null, max: number): string | null {
  if (text == null || text.length <= max) return text;
  return `${text.slice(0, max)}… (truncated, ${text.length} chars total)`;
}

export function callbackBody(row: FinishedRow, appBase: string | null): RunCallbackBody {
  const completed = row.status === 'completed';
  return {
    runId: row.id,
    agentId: row.agentId,
    status: String(row.status),
    output: bounded(callbackOutputText(row.output), MAX_OUTPUT_BYTES),
    cost: reported(row.totalCost),
    durationMs: reported(row.executionTime),
    error: completed ? null : bounded(row.error ? String(row.error) : `The run ended with status "${row.status}".`, MAX_ERROR_BYTES),
    runUrl: appBase ? `${appBase}/agents/${encodeURIComponent(row.agentId)}/runs/${encodeURIComponent(row.id)}` : null,
  };
}

/**
 * A callback URL as it is taken at the start of a run: trimmed, and
 * refused by the same SSRF rules every outbound webhook goes through
 * (url-validator.ts). Undefined when none was given.
 */
export function acceptCallbackUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new CallbackUrlRefused('callbackUrl must be a URL');
  const url = value.trim();
  if (url.length > 2048) throw new CallbackUrlRefused('callbackUrl is longer than 2048 characters');
  const verdict = validateUrl(url);
  if (!verdict.valid) throw new CallbackUrlRefused(`callbackUrl refused: ${verdict.error}`);
  return url;
}

export class CallbackUrlRefused extends Error {
  readonly code = 'CALLBACK_URL_REFUSED';
}

/** A start request's `callbackUrl`, accepted, or a 400 saying why not. */
export function callbackUrlOf(body: { callbackUrl?: unknown } | null | undefined): string | undefined {
  try {
    return acceptCallbackUrl(body?.callbackUrl);
  } catch (err: any) {
    if (!(err instanceof CallbackUrlRefused)) throw err;
    throw new HttpException({ success: false, message: err.message, error: err.code }, HttpStatus.BAD_REQUEST);
  }
}

/** How long enqueueing may take before the delivery is posted directly instead. */
export const CALLBACK_ENQUEUE_TIMEOUT_MS = 5_000;

/** A promise, or a rejection once `ms` have gone by without it settling. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the queue did not answer within ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** A row the callback is read from: the result, the URL, and what became of the callback so far. */
type CallbackRow = FinishedRow & { callbackUrl?: string | null; metadata?: Record<string, any> | null };

const CALLBACK_SELECT = {
  id: true,
  agentId: true,
  status: true,
  output: true,
  error: true,
  totalCost: true,
  executionTime: true,
  callbackUrl: true,
} as const;

/** A recorded outcome no later attempt may overwrite: the delivery is over, or the direct path has it. */
function settled(previous: CallbackOutcome | undefined): boolean {
  if (!previous) return false;
  return previous.via === 'direct' || previous.status !== 'pending';
}

/**
 * Hands a finished run's result to the callback URL its starter gave
 * (POST /agents/:id/runs or /invoke, `callbackUrl`): how the n8n node lets
 * a Wait node carry a workflow on once the run ends, however long a
 * person takes to approve or answer.
 *
 * An autonomous run is watched through its writes (onRunWritten): every
 * way a run ends, a last step, a cancel, a rejected approval, the reaper,
 * a lapsed lease, goes through writeRun, on whichever worker that is, and
 * the write that takes it from not done to done sends the callback. The
 * claim is the run's `deliveredAt` (claimDelivery), so it goes once. A
 * workflow run is handed in by whoever ended it (the engine, the cancel,
 * the reaper, the approval resume) and claims `callbackSentAt`.
 *
 * Whoever wins the claim puts the delivery on the run-callback queue
 * (run-callback.queue.ts), one job per run, and the queue's worker posts
 * it (attemptQueued): one POST per job attempt, the waits between them
 * held in Redis, so a worker restart in the middle loses nothing. When the
 * queue cannot take it (no Redis, or no answer in time) the delivery is
 * posted from here instead, with its retries in this process, and the run
 * says so.
 *
 * What became of the post is written on the run's metadata as
 * `callbackDelivery`. It never fails or slows the run.
 */
@Injectable()
export class RunCallbackService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RunCallbackService.name);
  private stop?: () => void;

  constructor(
    private readonly webhooks: AgentWebhookService,
    @InjectRepository(AgentRun) private readonly runs: Repository<AgentRun>,
    @InjectRepository(AgentExecution) private readonly executions: Repository<AgentExecution>,
    @Optional() private readonly config?: ConfigService,
    // Optional for the positional tests; without it every delivery is posted directly.
    @Optional() @InjectQueue(RUN_CALLBACK_QUEUE) private readonly queue?: Queue,
  ) {}

  onModuleInit(): void {
    this.stop = onRunWritten((written) => this.onRunWritten(written));
  }

  onModuleDestroy(): void {
    this.stop?.();
    this.stop = undefined;
  }

  /** A run write that ended the run: hand on its result. */
  onRunWritten(written: RunWritten): Promise<void> | void {
    if (written.progress) return;
    const was = String(written.before?.status ?? '');
    const now = String(written.after?.status ?? '');
    if (RUN_DONE.includes(was) || !RUN_DONE.includes(now)) return;
    return this.deliverRun(written.after.id);
  }

  /** Where people open a run in the app, or null when the install does not say. */
  private appBase(): string | null {
    const url = this.config?.get<string>('FRONTEND_URL') ?? process.env.FRONTEND_URL;
    if (!url) return null;
    let end = url.length;
    while (end > 0 && url[end - 1] === '/') end--;
    return url.slice(0, end);
  }

  /** Hand on a finished autonomous run's result to its callback URL, once. */
  async deliverRun(runId: string): Promise<void> {
    try {
      const run = await this.runs.findOne({ where: { id: runId }, select: CALLBACK_SELECT });
      if (!run?.callbackUrl || !RUN_DONE.includes(run.status)) return;
      if (!(await claimDelivery(this.runs, run.id, 'callback'))) return;
      await this.handOn('run', run);
    } catch (err: any) {
      this.logger.warn(`Could not hand on the result of run ${runId}: ${err?.message ?? err}`);
    }
  }

  /** Hand on a finished workflow run's result to its callback URL, once. */
  async deliverExecution(executionId: string): Promise<void> {
    try {
      const execution = await this.executions.findOne({ where: { id: executionId }, select: CALLBACK_SELECT });
      if (!execution?.callbackUrl || !EXECUTION_DONE.includes(execution.status)) return;
      const claimed = await this.executions.update(
        { id: execution.id, callbackSentAt: IsNull(), status: In(EXECUTION_DONE) },
        { callbackSentAt: new Date() },
      );
      if (!claimed.affected) return;
      await this.handOn('execution', execution as unknown as CallbackRow);
    } catch (err: any) {
      this.logger.warn(`Could not hand on the result of workflow run ${executionId}: ${err?.message ?? err}`);
    }
  }

  /**
   * A claimed delivery onto the queue: the job carries the run's id and
   * kind only, and its id is the run's, so enqueueing it twice is one job.
   * When the queue cannot take it, it is posted from here.
   */
  private async handOn(kind: RunCallbackKind, row: CallbackRow): Promise<void> {
    let queueError: string;
    if (this.queue) {
      try {
        await within(this.queue.add(RUN_CALLBACK_JOB, { kind, id: row.id } satisfies RunCallbackJobData, runCallbackJobOptions(kind, row.id)), CALLBACK_ENQUEUE_TIMEOUT_MS);
        return;
      } catch (err: any) {
        queueError = String(err?.message ?? err).slice(0, 200);
      }
    } else {
      queueError = 'the run-callback queue is not available';
    }
    this.logger.warn(`Callback for ${kind} ${row.id} not queued (${queueError}); posting it directly`);
    // Marked first, so a job that reached the queue after all leaves it alone (attemptQueued).
    await this.record(kind, row.id, { status: 'pending', attempts: 0, at: new Date().toISOString(), via: 'direct', queueError });
    const outcome = await this.webhooks.postCallback(row.callbackUrl as string, callbackBody(row, this.appBase()));
    this.report(row.id, outcome);
    await this.record(kind, row.id, { ...outcome, via: 'direct', queueError });
  }

  /**
   * One queued attempt (run-callback.processor.ts): `attempt` of
   * `attempts`, one POST. 'retry' when the answer is worth another and
   * there is one left, for the queue to make after its backoff; 'done'
   * otherwise, the outcome on the run. A delivery already settled (by an
   * earlier attempt whose job was re-run, or by the direct path) is left
   * alone. Throws only before posting (the row could not be read), so the
   * queue's retry never posts a delivery twice.
   */
  async attemptQueued(data: RunCallbackJobData, attempt: number, attempts: number): Promise<'done' | 'retry'> {
    const row = await this.read(data.kind, data.id);
    if (!row?.callbackUrl) return 'done';
    if (settled(row.metadata?.callbackDelivery)) return 'done';

    const tried = await this.webhooks.tryCallback(row.callbackUrl, callbackBody(row, this.appBase()));
    const posts = attempt - 1 + (tried.posted ? 1 : 0);
    const outcome: CallbackOutcome = {
      status: tried.status,
      ...(tried.statusCode !== undefined ? { statusCode: tried.statusCode } : {}),
      ...(tried.error ? { error: tried.error } : {}),
      attempts: posts,
      at: new Date().toISOString(),
      via: 'queue',
    };
    const again = tried.retryable && attempt < attempts;
    if (!again) this.report(data.id, outcome);
    try {
      await this.record(data.kind, data.id, again ? { ...outcome, status: 'pending' } : outcome);
    } catch (err: any) {
      this.logger.warn(`Could not record the callback of ${data.kind} ${data.id}: ${err?.message ?? err}`);
    }
    return again ? 'retry' : 'done';
  }

  /** The row a queued attempt posts from, the URL read explicitly (select:false). */
  private async read(kind: RunCallbackKind, id: string): Promise<CallbackRow | null> {
    const select = { ...CALLBACK_SELECT, metadata: true };
    if (kind === 'run') return this.runs.findOne({ where: { id }, select });
    return (await this.executions.findOne({ where: { id }, select })) as unknown as CallbackRow | null;
  }

  /** What became of the callback, onto the row's metadata as `callbackDelivery`. */
  private async record(kind: RunCallbackKind, id: string, outcome: CallbackOutcome): Promise<void> {
    if (kind === 'run') {
      await writeRun(this.runs, { id }, mergeMetadata({ callbackDelivery: outcome }));
      return;
    }
    // Merged into the row's metadata as it is now: the engine may have
    // written it since this read it.
    await this.executions
      .createQueryBuilder()
      .update(AgentExecution)
      .set({ metadata: () => `(COALESCE("metadata"::jsonb, '{}'::jsonb) || :delivery::jsonb)::json` } as any)
      .setParameter('delivery', JSON.stringify({ callbackDelivery: outcome }))
      .where('id = :id', { id })
      .execute();
  }

  /** A line in the log per finished delivery; never the URL, which carries the receiver's token. */
  private report(id: string, outcome: CallbackOutcome): void {
    if (outcome.status === 'delivered') this.logger.log(`Callback sent for run ${id} (${outcome.attempts} attempt(s))`);
    else this.logger.warn(`Callback for run ${id} ${outcome.status}: ${outcome.error ?? outcome.statusCode}`);
  }
}
