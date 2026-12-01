import { Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import axios from 'axios';

import { Agent } from '../../entities/agent.entity';
import { AgentExecution } from '../../entities/agent-execution.entity';
import { validateUrl } from '../../common/security/url-validator';
import { ssrfSafeHttpAgent, ssrfSafeHttpsAgent } from '../../common/security/ssrf-safe-agent';

/** Outbound webhook payload limits. */
export const MAX_OUTPUT_BYTES = 100 * 1024; // 100 KB
export const MAX_ERROR_BYTES = 1024;        // 1 KB
const MAX_REQUEST_BYTES = 1024 * 1024;  // 1 MB
const MAX_RESPONSE_BYTES = 16 * 1024;   // 16 KB — we don't need much from the receiver

/**
 * How long a run's callback waits before each retry (postCallback): about
 * two and a half minutes in all, plenty for an n8n execution to reach its
 * Wait node, short enough that nothing is left pending for long.
 */
export const CALLBACK_RETRY_DELAYS_MS = [5_000, 30_000, 120_000];

/**
 * What became of a callback, as it is written onto the run. `via` says
 * how it went: on the run-callback queue (run-callback.processor.ts), or
 * straight from the process that ended the run because the queue could
 * not take it, `queueError` saying why. `pending` is a queued delivery
 * between attempts.
 */
export interface CallbackOutcome {
  status: 'delivered' | 'failed' | 'blocked' | 'pending';
  statusCode?: number;
  error?: string;
  attempts: number;
  at: string;
  via?: 'queue' | 'direct';
  queueError?: string;
}

/** One POST of a callback (tryCallback): what it got, and whether another is worth it. */
export interface CallbackTry {
  status: 'delivered' | 'failed' | 'blocked';
  statusCode?: number;
  error?: string;
  /** Whether a request went out: a URL the gate refuses is never sent. */
  posted: boolean;
  /** A failure worth another try (isRetryableCallback); never a delivery or a block. */
  retryable: boolean;
}

/** No answer at all, a 409 (n8n: not waiting yet), a 429 or a 5xx: worth another try. */
export function isRetryableCallback(statusCode: number | undefined): boolean {
  return statusCode === undefined || statusCode === 409 || statusCode === 429 || statusCode >= 500;
}

@Injectable()
export class AgentWebhookService {
  private readonly logger = new Logger(AgentWebhookService.name);

  constructor(
    // @Optional() so the many unit tests that construct this service
    // with no arguments keep working; without it the outcome is simply
    // not recorded, which is the old behaviour.
    @Optional()
    @InjectRepository(AgentExecution)
    private readonly executions?: Repository<AgentExecution>,
  ) {}

  /**
   * Record what became of a delivery, on the run it belongs to.
   *
   * Refusing an invalid URL at save time stopped the typo case. It did
   * nothing for the receiver that starts returning 500s a week later:
   * every failure was a logger.warn and nothing else, so the agent kept
   * reporting "completed", the webhook kept reading as configured, and
   * zero deliveries arrived with no trace anywhere in the product. Not
   * failing the run is right; not telling anyone was a separate
   * decision.
   */
  private async record(
    execution: AgentExecution,
    delivery: { status: 'delivered' | 'failed' | 'blocked'; statusCode?: number; error?: string },
  ): Promise<void> {
    const stamped = { ...delivery, at: new Date().toISOString() };
    execution.metadata = { ...(execution.metadata ?? {}), webhookDelivery: stamped };
    try {
      await this.executions?.update(execution.id, { metadata: execution.metadata });
    } catch (err: any) {
      // Recording the outcome must not become its own failure.
      this.logger.warn(`Could not record webhook outcome for ${execution.id}: ${err?.message ?? err}`);
    }
  }

  /**
   * POST a finished run to the agent's webhook URL.
   *
   * A scheduled run goes to the webhook only when its schedule chose the
   * webhook as where the result goes ("Send the result to"); a result
   * bound for a channel, or for nowhere but the run history, does not also
   * go to the webhook. Every other run (Try it, the API, a webhook
   * trigger) goes as before. `chosen` says the caller already knows the
   * webhook was chosen (an autonomous run's schedule, read when it
   * started); `record` writes the outcome somewhere other than the
   * executions table (an autonomous run's row).
   */
  async sendExecutionWebhook(
    agent: Agent,
    execution: AgentExecution,
    opts: { chosen?: boolean; record?: (delivery: Record<string, any>) => Promise<void> } = {},
  ): Promise<void> {
    const webhookUrl = agent.webhookUrl;
    if (!webhookUrl) return;
    if (
      !opts.chosen &&
      execution.metadata?.triggerType === 'scheduled' &&
      agent.settings?.schedule?.deliverTo?.kind !== 'webhook'
    ) {
      return;
    }
    const record = (delivery: { status: 'delivered' | 'failed' | 'blocked'; statusCode?: number; error?: string }) =>
      opts.record
        ? opts.record({ ...delivery, at: new Date().toISOString() }).catch(() => undefined)
        : this.record(execution, delivery);

    // SSRF guard. webhookUrl is user-controlled per agent and would otherwise
    // let any user point at 169.254.169.254, localhost:6379, etc., and have
    // the backend make the request on their behalf.
    const validation = validateUrl(webhookUrl);
    if (!validation.valid) {
      this.logger.warn(
        `Webhook blocked for execution ${execution.id}: ${validation.error}`,
      );
      await record({ status: 'blocked', error: validation.error });
      return;
    }

    try {
      const response = await this.post(webhookUrl, {
        event: 'agent.execution.completed',
        timestamp: new Date().toISOString(),
        agent: { id: agent.id, name: agent.name },
        execution: {
          id: execution.id,
          status: execution.status,
          output: this.truncateForPayload(execution.output, MAX_OUTPUT_BYTES),
          executionTime: execution.executionTime,
          totalCost: execution.totalCost,
          totalTokens: execution.totalTokens,
          error: this.truncateString(execution.error, MAX_ERROR_BYTES),
        },
      });
      this.logger.log(`Webhook sent for execution ${execution.id} to ${webhookUrl}`);
      await record({ status: 'delivered', statusCode: response?.status });
    } catch (err: any) {
      this.logger.warn(`Webhook failed for execution ${execution.id}: ${err.message}`);
      // Don't throw -- a webhook failure must not fail the execution.
      // It is written onto the run instead, so somebody can see it.
      await record({
        status: 'failed',
        statusCode: err?.response?.status,
        error: String(err?.message ?? err).slice(0, 500),
      });
    }
  }

  /**
   * POST a run's result to the callback URL its starter gave, retrying in
   * this process: the direct path run-callback.service.ts takes only when
   * the run-callback queue cannot take the delivery. The queued path makes
   * one tryCallback per job attempt and lets the queue wait between them,
   * so a worker restart does not drop the rest (run-callback.processor.ts).
   *
   * The receiver is usually an n8n execution that has to reach its Wait
   * node before it will take the call, and until it has, n8n answers 409
   * ("is running already"). A run that finishes in a second beats it
   * there. So a refused connection, a timeout, a 409, a 429 or a 5xx is
   * tried again after each of `retryDelaysMs`; any other answer, and a URL
   * the gate refuses, is final.
   */
  async postCallback(
    url: string,
    body: Record<string, any>,
    opts: { retryDelaysMs?: number[]; sleep?: (ms: number) => Promise<void> } = {},
  ): Promise<CallbackOutcome> {
    const delays = opts.retryDelaysMs ?? CALLBACK_RETRY_DELAYS_MS;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    let attempts = 0;
    for (;;) {
      const tried = await this.tryCallback(url, body);
      if (tried.posted) attempts++;
      if (!tried.retryable || attempts > delays.length) {
        return { status: tried.status, statusCode: tried.statusCode, error: tried.error, attempts, at: new Date().toISOString() };
      }
      await sleep(delays[attempts - 1]);
    }
  }

  /**
   * One POST of a run's result to its callback URL, through the same SSRF
   * gate, pinned agents and limits as the agent's webhook, and whether it
   * is worth another (isRetryableCallback). A URL the gate refuses, and a
   * name that resolves to a private address, are blocked and final.
   */
  async tryCallback(url: string, body: Record<string, any>): Promise<CallbackTry> {
    const validation = validateUrl(url);
    if (!validation.valid) {
      return { status: 'blocked', error: validation.error, posted: false, retryable: false };
    }
    try {
      const response = await this.post(url, body);
      return { status: 'delivered', statusCode: response?.status, posted: true, retryable: false };
    } catch (err: any) {
      const statusCode: number | undefined = err?.response?.status;
      const error = String(err?.message ?? err).slice(0, 500);
      // The name resolved to a private address: refused at connect, and
      // it will be refused the same way every time.
      if (err?.code === 'ERR_SSRF_BLOCKED') {
        return { status: 'blocked', error, posted: true, retryable: false };
      }
      return { status: 'failed', statusCode, error, posted: true, retryable: isRetryableCallback(statusCode) };
    }
  }

  /** The one outbound POST both deliveries make. */
  private post(url: string, body: Record<string, any>) {
    return axios.post(url, body, {
      timeout: 5000,
      maxContentLength: MAX_RESPONSE_BYTES,
      maxBodyLength: MAX_REQUEST_BYTES,
      // maxRedirects: 0 so the webhook target can't 3xx us into an
      // internal host we would otherwise have refused at
      // validateUrl time. axios defaults to 5 redirects, which
      // silently defeats the SSRF gate above — the initial URL
      // passes the check, then the server redirects us to
      // 169.254.169.254/… and axios follows. Disable redirect
      // chasing entirely; an honest webhook endpoint responds 2xx
      // directly.
      maxRedirects: 0,
      // The string check above does not see what the name resolves to;
      // the pinned agents refuse a private address at connect time.
      httpAgent: ssrfSafeHttpAgent,
      httpsAgent: ssrfSafeHttpsAgent,
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'almyty-webhook/1.0',
      },
    });
  }

  /**
   * Truncate a value for inclusion in the outbound payload. Strings get a
   * size cap with a "(truncated)" suffix; objects get JSON-stringified and
   * truncated the same way (the receiver still gets a string, which is the
   * common contract for webhooks rendering output in dashboards/logs).
   */
  private truncateForPayload(value: any, maxBytes: number): any {
    if (value == null) return value;
    if (typeof value === 'string') return this.truncateString(value, maxBytes);
    try {
      return this.truncateString(JSON.stringify(value), maxBytes);
    } catch {
      return '[unserialisable]';
    }
  }

  private truncateString(value: string | null | undefined, maxBytes: number): string | null | undefined {
    if (value == null) return value;
    if (value.length <= maxBytes) return value;
    return `${value.slice(0, maxBytes)}… (truncated, ${value.length} chars total)`;
  }
}
