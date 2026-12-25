import { Repository } from 'typeorm';
import { Request, Response } from 'express';

import { Gateway } from '../../entities/gateway.entity';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { Message } from '../../entities/message.entity';

import { AgentRuntimeService } from '../agents/agent-runtime.service';
import { gatewayPrincipal } from '../../common/authorization/execution-access.service';
import { findGatewayRun } from '../gateways/gateway-servable';
import { MetricsRecorderService } from '../../common/metrics/metrics-recorder.service';
import { MetricType } from '../../entities/usage-metric.entity';
import { withChannelPolicy, type ChannelPolicy } from '../gateways/channel-policy.service';
import { agentRunToTask, type TaskViewOptions } from './a2a-task.mapper';
import { a2aPartsToAgentInput } from './a2a-part.mapper';
import type {
  Task,
  TaskState,
  JsonRpcResponse,
  StreamResponse,
  TaskStatusUpdateEvent,
  TaskArtifactUpdateEvent,
} from './types/a2a-spec.types';
import { A2A_ERROR_CODES, TERMINAL_TASK_STATES } from './types/a2a-spec.types';

/**
 * SSE keep-alive cadence, matching the MCP Streamable HTTP transport. Well
 * under a typical nginx/LB idle timeout, so a long agent run does not get its
 * stream reaped mid-task with the client never seeing a terminal event.
 */
const KEEPALIVE_INTERVAL_MS = 15_000;

/**
 * How long one A2A stream follows a run. Long enough to sit through a
 * provider-side approval of ordinary length; past it the stream ends with
 * the task's current state and the caller re-attaches with SubscribeToTask.
 */
export const A2A_STREAM_TIMEOUT_MS = 30 * 60 * 1000;

/** The run events after which the task may look different to the caller. */
const LIFECYCLE_EVENTS: ReadonlySet<string> = new Set([
  'step.completed',
  'approval.decided',
  'run.completed',
  'run.failed',
  'run.cancelled',
]);

/** States in which the caller must act before the task goes on; a stream ends there. */
const INTERRUPTED_TASK_STATES: readonly TaskState[] = ['TASK_STATE_INPUT_REQUIRED', 'TASK_STATE_AUTH_REQUIRED'];

/**
 * The context a caller names: `message.contextId` (v1.0, where the Message
 * carries it) or a top-level `params.contextId` (older clients). SendMessage
 * and the streaming methods read it the same way.
 */
export function callerContextIdOf(params: any): string | undefined {
  const id = params?.message?.contextId ?? params?.contextId;
  return typeof id === 'string' && id.trim() ? id : undefined;
}

export class A2AMessageHandler {
  constructor(
    private readonly agentRuntimeService: AgentRuntimeService,
    private readonly runRepository: Repository<AgentRun>,
    private readonly messageRepository: Repository<Message>,
    private readonly helpers: {
      pollForCompletion: (runId: string, organizationId: string, view?: TaskViewOptions) => Promise<Task>;
      getRunMessages: (run: AgentRun) => Promise<Message[]>;
      /** A context of `gateway`'s own agent (findGatewayRun, or the caller's own contextId), or null. */
      findActiveRunByConversationId: (conversationId: string, gateway: Gateway) => Promise<AgentRun | null>;
      writeStreamResponse: (res: Response, rpcId: string | number, payload: StreamResponse) => void;
      jsonRpcError: (id: string | number | null, code: number, message: string, data?: any) => JsonRpcResponse;
    },
    private readonly metrics?: MetricsRecorderService,
  ) {}

  /**
   * Whether the client asked us to hold the response until the task settles.
   *
   * The flag changed name AND polarity between versions:
   *   - v0.2.x / v0.3.x: `configuration.blocking` — true means wait.
   *   - v1.0: `configuration.returnImmediately` — true means DON'T wait, and
   *     the proto default of false means the server MUST wait until the task
   *     reaches a terminal or interrupted state.
   *
   * We emit v1.0, so we honour v1.0's default: no configuration, or a
   * configuration that states neither flag, means wait. A v1.0 client that
   * sends nothing expects a settled Task, and handing it a SUBMITTED one is
   * a conformance failure the client cannot detect — it reads an unfinished
   * task as the answer.
   *
   * A v0.x client is unaffected in practice: `blocking` is the only flag it
   * knows, and stating it either way still decides. The one behaviour that
   * changes is a v0.x client that sends no configuration at all and relied
   * on `blocking` defaulting to false; such a client now waits up to
   * SEND_POLL_TIMEOUT_MS, and gets a settled task rather than one it would
   * have had to poll for.
   */
  private shouldBlock(params: any): boolean {
    const config = params?.configuration;
    if (!config) return true;
    if (config.returnImmediately === false) return true;
    if (config.returnImmediately === true) return false;
    if (config.blocking === true) return true;
    if (config.blocking === false) return false;
    return true;
  }

  /** A new agent run started via A2A is one workflow execution. */
  private recordWorkflow(gateway: Gateway): void {
    this.metrics?.record(MetricType.A2A_WORKFLOW, {
      organizationId: gateway.organizationId,
      dimensions: { agentId: gateway.agentId },
    });
  }

  /**
   * Where a message lands: input for a run of this context that waits for
   * it, or a new run. A new run in a context the caller named carries that
   * context id (so GetTask, ListTasks and a later message find it) and goes
   * on the conversation of the context's last run, so the agent has what was
   * said before. Shared by SendMessage and the streaming methods.
   */
  private async deliver(
    gateway: Gateway,
    text: string,
    contextId: string | undefined,
    policy?: ChannelPolicy | null,
  ): Promise<{ run: AgentRun; created: boolean; busy?: boolean }> {
    // A context of this gateway's agent only: another agent's context id
    // reads as one never seen, and starts a fresh run of this agent.
    const existing = contextId ? await this.helpers.findActiveRunByConversationId(contextId, gateway) : null;
    if (existing?.status === AgentRunStatus.WAITING_INPUT) {
      await this.agentRuntimeService.sendInput(existing.id, gateway.organizationId, text);
      return { run: existing, created: false };
    }
    // Still working on the last message: report it rather than start a second run.
    if (existing && !existing.isDone()) return { run: existing, created: false, busy: true };

    const run = await this.agentRuntimeService.startRun(
      gateway.agentId,
      gateway.organizationId,
      null, // no user context in A2A calls
      text,
      // Runs in the gateway's scope: an A2A gateway serves its agent only
      // when its own visibility covers it, re-checked on every message.
      withChannelPolicy(policy, {
        principal: gatewayPrincipal(gateway),
        ...(existing?.conversationId ? { conversationId: existing.conversationId } : {}),
        // Part of the row as created, not a write after the run began.
        ...(contextId ? { metadata: { a2aContextId: contextId } } : {}),
      }),
    );
    this.recordWorkflow(gateway);
    return { run, created: true };
  }

  /**
   * Start or continue an agent run and wait for completion (with timeout).
   *
   * NOTE: Only autonomous agents are supported via A2A right now because
   * AgentRuntimeService.startRun rejects non-autonomous agents (line 145).
   * Workflow agents should use the invoke/stream endpoints instead.
   */
  async handleMessageSend(
    gateway: Gateway,
    params: any,
    _rpcId: string | number,
    // The channel this A2A gateway is, already admitted by the caller:
    // every run below starts with its cost cap, channel stamp and memory rule.
    policy?: ChannelPolicy | null,
    view: TaskViewOptions = {},
  ): Promise<Task> {
    if (!params?.message?.parts || !Array.isArray(params.message.parts)) {
      throw Object.assign(new Error('Invalid params: message.parts must be an array'), {
        code: A2A_ERROR_CODES.INVALID_PARAMS,
      });
    }

    const { text } = a2aPartsToAgentInput(params.message.parts);

    // If message.taskId is provided, continue that specific task
    if (params.message?.taskId) {
      const taskId = params.message.taskId;
      // Only a task of this gateway's agent can be continued: another
      // agent's task id is not found, as an unknown one is.
      const existingRun = await findGatewayRun(this.runRepository, gateway, { id: taskId });
      if (!existingRun) {
        throw Object.assign(new Error('Task not found'), {
          code: A2A_ERROR_CODES.TASK_NOT_FOUND,
        });
      }
      if (existingRun.status === AgentRunStatus.WAITING_INPUT) {
        await this.agentRuntimeService.sendInput(existingRun.id, gateway.organizationId, text);
        return this.settle(existingRun, gateway, params, view, false);
      }
      // Start a new run in the same conversation, returning the original task ID
      const newRun = await this.agentRuntimeService.startRun(
        gateway.agentId,
        gateway.organizationId,
        null,
        text,
        withChannelPolicy(policy, {
          ...(existingRun.conversationId ? { conversationId: existingRun.conversationId } : {}),
          ...(existingRun.metadata?.a2aContextId ? { metadata: { a2aContextId: existingRun.metadata.a2aContextId } } : {}),
          principal: gatewayPrincipal(gateway),
        }),
      );
      this.recordWorkflow(gateway);
      const task = await this.settle(newRun, gateway, params, view, true);
      task.id = taskId; // preserve the task ID the client expects
      return task;
    }

    const { run, created, busy } = await this.deliver(gateway, text, callerContextIdOf(params), policy);
    if (busy) {
      // Run exists but is still processing -- return current state
      const msgs = await this.helpers.getRunMessages(run);
      return agentRunToTask(run, msgs, view);
    }
    return this.settle(run, gateway, params, view, created);
  }

  /**
   * The task a SendMessage answers with: settled when the caller waits (see
   * shouldBlock), else as it stands, SUBMITTED for one this request created.
   */
  private async settle(
    run: AgentRun,
    gateway: Gateway,
    params: any,
    view: TaskViewOptions,
    created: boolean,
  ): Promise<Task> {
    if (this.shouldBlock(params)) {
      return this.helpers.pollForCompletion(run.id, gateway.organizationId, view);
    }
    // A run this request created is as startRun returned it; one that was
    // handed input has moved on since it was read.
    const current = created ? run : await this.agentRuntimeService.getRun(run.id, gateway.organizationId);
    const messages = await this.helpers.getRunMessages(current);
    return agentRunToTask(current, messages, { ...view, submitted: created });
  }

  async handleMessageStream(
    gateway: Gateway,
    params: any,
    rpcId: string | number,
    req: Request,
    res: Response,
    policy?: ChannelPolicy | null,
    view: TaskViewOptions = {},
  ): Promise<void> {
    if (!params?.message?.parts) {
      const error = this.helpers.jsonRpcError(rpcId, A2A_ERROR_CODES.INVALID_PARAMS, 'Missing message.parts in params');
      res.json(error);
      return;
    }

    const { text } = a2aPartsToAgentInput(params.message.parts);

    this.openSseStream(res);

    const { run, created } = await this.deliver(gateway, text, callerContextIdOf(params), policy);

    // The task first: SUBMITTED for one this message created, else as it stands.
    const messages = await this.helpers.getRunMessages(run);
    this.helpers.writeStreamResponse(res, rpcId, { task: agentRunToTask(run, messages, { ...view, submitted: created }) });

    await this.pipeRunToStream(run.id, rpcId, req, res, view);
  }

  /**
   * `SubscribeToTask` (v1.0) / `tasks/resubscribe` (v0.2.x, v0.3.x): reattach
   * an SSE stream to a task that is already running, for a client whose
   * original stream dropped. Without this a lost stream is unrecoverable while
   * the agent card advertises `capabilities.streaming`.
   */
  async handleTaskSubscribe(
    gateway: Gateway,
    params: any,
    rpcId: string | number,
    req: Request,
    res: Response,
    view: TaskViewOptions = {},
  ): Promise<void> {
    if (!params?.id) {
      throw Object.assign(new Error('Missing task id'), {
        code: A2A_ERROR_CODES.INVALID_PARAMS,
      });
    }

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(params.id)) {
      throw Object.assign(new Error('Task not found'), {
        code: A2A_ERROR_CODES.TASK_NOT_FOUND,
      });
    }

    // Only a run of this gateway's agent; any other is not found.
    const run = await findGatewayRun(this.runRepository, gateway, { id: params.id });
    if (!run) {
      throw Object.assign(new Error('Task not found'), {
        code: A2A_ERROR_CODES.TASK_NOT_FOUND,
      });
    }

    const messages = await this.helpers.getRunMessages(run);
    const task = agentRunToTask(run, messages, view);

    // Spec: subscribing to a task in a terminal state is an unsupported
    // operation -- there will never be another event to deliver.
    if (TERMINAL_TASK_STATES.includes(task.status.state)) {
      throw Object.assign(new Error('Task is in a terminal state and cannot be subscribed to'), {
        code: A2A_ERROR_CODES.UNSUPPORTED_OPERATION,
      });
    }

    this.openSseStream(res);

    // Replay the task's current state first so a reattaching client is not
    // left guessing about everything it missed while disconnected.
    this.helpers.writeStreamResponse(res, rpcId, { task });

    await this.pipeRunToStream(run.id, rpcId, req, res, view);
  }

  // --- SSE plumbing ------------------------------------------------------

  /**
   * SSE response headers.
   *
   * `no-transform` keeps the compression() middleware from gzip-buffering the
   * stream, and `X-Accel-Buffering: no` keeps nginx from holding events; both
   * are what the MCP Streamable HTTP transport uses and both are load-bearing
   * behind the ingress.
   */
  private openSseStream(res: Response): void {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
  }

  /** Whether the client is still there to write to. */
  private open(res: Response): boolean {
    return !res.writableEnded && !res.destroyed;
  }

  /**
   * Follow a run to its end on an open SSE response, as A2A StreamResponse
   * frames, then end the response.
   *
   * The run's events are read from its Redis stream (`run:<id>:events`,
   * AgentRuntimeService.subscribeRunEvents), the stream hosted chat reads,
   * not from a pod-local emitter: the run usually steps on another pod than
   * the one holding this connection, and an emitter there never fires here.
   * The stream is read from its start, so a task subscribed to late is
   * caught up from the log rather than missing what came before.
   *
   * Each lifecycle event (a step ended, an approval was decided, the run
   * ended) is answered with the task as it now stands: a statusUpdate when
   * its state or status message changed (WORKING, WORKING "Waiting for
   * approval from ...", INPUT_REQUIRED), and at the end the artifact, then the
   * terminal statusUpdate (COMPLETED, or REJECTED when a person turned the
   * approval down and the run stopped). Frames go out one at a time in order, and the
   * response ends only after the last one is written: the old handler wrote
   * from an async listener that raced a synchronous end().
   *
   * The stream ends at a terminal state, at an interrupted one (the caller
   * must act: send input), when the caller goes away, or at
   * A2A_STREAM_TIMEOUT_MS; the caller re-attaches with SubscribeToTask.
   */
  private async pipeRunToStream(
    runId: string,
    rpcId: string | number,
    req: Request,
    res: Response,
    view: TaskViewOptions,
  ): Promise<void> {
    const stop = new AbortController();
    req.on?.('close', () => stop.abort());

    // Keep-alive comment frames. SSE comments are ignored by every conforming
    // client but keep the connection from going idle at the proxy.
    const keepAlive = setInterval(() => {
      if (!this.open(res)) return;
      try {
        res.write(': keep-alive\n\n');
      } catch {
        /* client gone; the close handler cleans up */
      }
    }, KEEPALIVE_INTERVAL_MS);
    keepAlive.unref?.();

    let lastShown: string | null = null;
    let finished = false;

    // Write the task as it now stands. True once nothing more will come.
    const showRun = async (): Promise<void> => {
      if (finished || !this.open(res)) return;
      const run = await this.runRepository.findOne({ where: { id: runId } });
      if (!run) {
        finished = true;
        return;
      }
      const messages = await this.helpers.getRunMessages(run);
      const task = agentRunToTask(run, messages, view);
      const state = task.status.state;
      if (TERMINAL_TASK_STATES.includes(state)) {
        this.writeArtifactUpdates(res, rpcId, task);
        this.writeStatusUpdate(res, rpcId, task);
        finished = true;
        return;
      }
      const shown = `${state}\n${statusTextOf(task)}`;
      if (shown !== lastShown) {
        this.writeStatusUpdate(res, rpcId, task);
        lastShown = shown;
      }
      if (INTERRUPTED_TASK_STATES.includes(state)) finished = true;
    };

    // Frames go out strictly one after another.
    let queue: Promise<void> = Promise.resolve();
    const enqueue = () => {
      queue = queue
        .then(showRun)
        .then(() => {
          if (finished) stop.abort();
        })
        .catch(() => {
          /* a failed read leaves the next event to try again */
        });
      return queue;
    };

    try {
      await enqueue();
      if (!finished && !stop.signal.aborted) {
        try {
          await this.agentRuntimeService.subscribeRunEvents(
            runId,
            (event) => {
              if (LIFECYCLE_EVENTS.has(event.type)) void enqueue();
            },
            stop.signal,
            A2A_STREAM_TIMEOUT_MS,
          );
        } catch {
          // The event stream could not be read (Redis away): the stream
          // closes with the task as it stands, and the caller re-attaches.
        }
      }
      await queue;
      // The stream's own end (terminal event, time limit) with the task not
      // shown as settled: show where it stands now.
      if (!finished && this.open(res)) await enqueue();
    } finally {
      clearInterval(keepAlive);
      if (this.open(res)) res.end();
    }
  }

  private writeStatusUpdate(res: Response, rpcId: string | number, task: Task): void {
    if (!this.open(res)) return;
    const statusUpdate: TaskStatusUpdateEvent = {
      taskId: task.id,
      contextId: task.contextId ?? task.id,
      status: task.status,
    };
    this.helpers.writeStreamResponse(res, rpcId, { statusUpdate });
  }

  private writeArtifactUpdates(res: Response, rpcId: string | number, task: Task): void {
    if (!task.artifacts?.length || !this.open(res)) return;
    for (const artifact of task.artifacts) {
      const artifactUpdate: TaskArtifactUpdateEvent = {
        taskId: task.id,
        contextId: task.contextId ?? task.id,
        artifact,
        lastChunk: true,
      };
      this.helpers.writeStreamResponse(res, rpcId, { artifactUpdate });
    }
  }
}

/** The text of a task's status message, empty when it has none. */
function statusTextOf(task: Task): string {
  return (task.status.message?.parts ?? []).map((p) => p.text ?? '').join('\n');
}
