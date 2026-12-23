import { BadRequestException, ForbiddenException, Injectable, NotFoundException, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { LessThan } from 'typeorm';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { Message } from '../../entities/message.entity';
import { AgentRuntimeService } from './agent-runtime.service';
import { writeRun } from './run-event-writer';
import { clientToolStep, clientToolTimeoutMs, pendingClientToolCalls, type PendingClientToolCall } from './client-tools';
import { maskSecretText } from './tool-event-details';

/** The longest result of a client tool call kept as its tool result. */
export const MAX_CLIENT_TOOL_RESULT_CHARS = 200_000;
const SWEEP_INTERVAL_MS = 60_000;
const SWEEP_BATCH = 100;
/** How far up a child run's parents the result route looks for the agent in its URL. */
const MAX_CHILD_DEPTH = 4;

/** What the caller hands back for one call. */
export interface ClientToolOutcome {
  result?: string;
  error?: string;
}

/**
 * The outcomes of client tool calls (client-tools.ts), handed back by the
 * run's caller, and the calls nobody answered in time.
 */
@Injectable()
export class ClientToolsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ClientToolsService.name);
  private timer?: NodeJS.Timeout;

  constructor(private readonly runtime: AgentRuntimeService) {}

  onModuleInit(): void {
    this.timer = setInterval(() => {
      this.expireOverdueCalls().catch((err) => this.logger.warn(`Client tool timeout sweep failed: ${err?.message ?? err}`));
    }, SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * One call's outcome, from the person who started the run (the ACP
   * server runs as them): written as the call's result, and the run
   * resumes once it waits on no other call.
   */
  async submit(args: {
    agentId: string;
    runId: string;
    organizationId: string;
    userId: string;
    toolCallId: unknown;
    result?: unknown;
    error?: unknown;
  }): Promise<AgentRun> {
    if (typeof args.toolCallId !== 'string' || !args.toolCallId) throw new BadRequestException('toolCallId is required');
    if (args.result !== undefined && typeof args.result !== 'string') throw new BadRequestException('result must be a string');
    if (args.error !== undefined && typeof args.error !== 'string') throw new BadRequestException('error must be a string');
    if (args.result === undefined && args.error === undefined) throw new BadRequestException('Give a result or an error');
    // Scoped to the caller's organization and the agent in the URL: another's
    // run is not found. A strategy's child run (an explorer, a teammate)
    // counts as the agent's when a run of that agent started it: its editor
    // calls reach the client on the parent's stream, which knows only the
    // parent's agent.
    const run = await this.runtime.getRun(args.runId, args.organizationId);
    if (!(await this.belongsToAgent(run, args.agentId))) throw new NotFoundException('Run not found');
    // Only the run's own starter: the calls were declared by their client,
    // and a result is what the model will act on.
    if (!run.userId || run.userId !== args.userId) {
      throw new ForbiddenException('Only the person who started this run can hand back its editor tool results');
    }
    if (run.status !== AgentRunStatus.WAITING_CLIENT_TOOL) {
      throw new BadRequestException(`Run is not waiting for an editor tool result (it is ${run.status})`);
    }
    // Secrets in what the editor handed back (`env`, a .env file) are masked
    // before the run keeps it or the model reads it (tool-event-details.ts);
    // the ACP server redacts them on the user's machine first, this is the
    // floor for any other caller.
    const outcome: ClientToolOutcome = args.error !== undefined
      ? { error: maskSecretText(clip(args.error as string)) || 'The editor tool call failed' }
      : { result: maskSecretText(clip(args.result as string)) };
    const written = await this.resolve(run, args.toolCallId, outcome);
    if (!written) throw new BadRequestException(`No editor tool call ${args.toolCallId} is waiting on this run`);
    return written;
  }

  /** Whether the run is the agent's, or a child run (at any depth, up to a few levels) of one of its runs. */
  private async belongsToAgent(run: Pick<AgentRun, 'agentId' | 'parentRunId' | 'organizationId'>, agentId: string): Promise<boolean> {
    let current: Pick<AgentRun, 'agentId' | 'parentRunId'> | null = run;
    for (let depth = 0; current && depth <= MAX_CHILD_DEPTH; depth++) {
      if (current.agentId === agentId) return true;
      if (!current.parentRunId) return false;
      current = await this.runtime.runRepository.findOne({
        where: { id: current.parentRunId, organizationId: run.organizationId },
        select: { id: true, agentId: true, parentRunId: true },
      });
    }
    return false;
  }

  /**
   * Fail the calls no one answered within CLIENT_TOOL_TIMEOUT_MS, so their
   * runs go on (the model reads why) instead of waiting for good.
   */
  async expireOverdueCalls(now = new Date()): Promise<number> {
    const timeoutMs = clientToolTimeoutMs();
    const cutoff = new Date(now.getTime() - timeoutMs);
    const waiting = await this.runtime.runRepository.find({
      where: { status: AgentRunStatus.WAITING_CLIENT_TOOL, updatedAt: LessThan(cutoff) },
      select: { id: true, organizationId: true, agentId: true },
      take: SWEEP_BATCH,
    });
    let expired = 0;
    for (const row of waiting) {
      try {
        const run = await this.runtime.getRun(row.id, row.organizationId, row.agentId);
        for (const call of pendingClientToolCalls(run)) {
          const asked = Date.parse(call.requestedAt);
          if (Number.isFinite(asked) && now.getTime() - asked < timeoutMs) continue;
          const minutes = Math.round(timeoutMs / 60_000);
          const error = `The editor did not answer within ${minutes} minute${minutes === 1 ? '' : 's'}, so ${call.toolName} was not run. The user may have closed the editor or not answered its prompt.`;
          const latest = await this.runtime.getRun(row.id, row.organizationId, row.agentId);
          if (latest.status !== AgentRunStatus.WAITING_CLIENT_TOOL) break;
          if (await this.resolve(latest, call.toolCallId, { error }, now)) expired++;
        }
      } catch (err: any) {
        this.logger.warn(`Could not time out the editor tool calls of run ${row.id}: ${err?.message ?? err}`);
      }
    }
    if (expired) this.logger.log(`Timed out ${expired} editor tool call(s)`);
    return expired;
  }

  /**
   * Write one call's outcome: its step on the run and the call off the
   * waiting list, in one write guarded on the run still waiting on it;
   * then its tool result in the conversation, the event, and the resume
   * when it was the last. Null when the run no longer waits on that call.
   */
  private async resolve(run: AgentRun, toolCallId: string, outcome: ClientToolOutcome, now = new Date()): Promise<AgentRun | null> {
    let call: PendingClientToolCall | undefined;
    let resumed = false;
    const written = await writeRun(this.runtime.runRepository, { id: run.id, status: AgentRunStatus.WAITING_CLIENT_TOOL }, (row) => {
      const pending = pendingClientToolCalls(row);
      call = pending.find((c) => c.toolCallId === toolCallId);
      if (!call) return null;
      const rest = pending.filter((c) => c.toolCallId !== toolCallId);
      const { pendingClientToolCalls: _answered, ...memory } = row.workingMemory || {};
      resumed = rest.length === 0;
      return {
        steps: [...(row.steps || []), clientToolStep(call, outcome, now)],
        workingMemory: rest.length ? { ...memory, pendingClientToolCalls: rest } : memory,
        status: resumed ? AgentRunStatus.RUNNING : AgentRunStatus.WAITING_CLIENT_TOOL,
      };
    });
    if (!written || !call) return null;

    if (run.conversationId) {
      const content = outcome.error ?? outcome.result ?? '';
      const msg = Message.createToolResultMessage(run.conversationId, toolCallId, content, outcome.error);
      msg.runId = run.id;
      await this.runtime.messageRepository.save(msg);
    }
    this.runtime.emitEvent(run.id, 'tool.result', {
      step: written.currentStep,
      toolCallId,
      tool: call.toolName,
      success: !outcome.error,
      status: outcome.error ? 'error' : 'ok',
      ranIn: 'editor',
      ...(outcome.error ? { error: outcome.error } : {}),
      executionTime: Math.max(0, now.getTime() - (Date.parse(call.requestedAt) || now.getTime())),
    });

    if (resumed) await this.runtime.queueResume(run.id, written.currentStep);
    return written;
  }
}

function clip(text: string): string {
  return text.length > MAX_CLIENT_TOOL_RESULT_CHARS ? `${text.slice(0, MAX_CLIENT_TOOL_RESULT_CHARS)}\n… (cut at ${MAX_CLIENT_TOOL_RESULT_CHARS} characters)` : text;
}
