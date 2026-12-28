import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { Agent } from '../../entities/agent.entity';
import { AgentRun } from '../../entities/agent-run.entity';
import { Tool } from '../../entities/tool.entity';
import { Organization } from '../../entities/organization.entity';
import { Message } from '../../entities/message.entity';
import { BUILT_IN_TOOLS } from './agent-runtime.service';
import { AgentConstraintsService } from '../agent-constraints/agent-constraints.service';
import { buildCollaborationContext } from './collaboration-participants';
import { messageContentForModel } from './attached-files';
import { memorySettings, type AgentMemoryConfig } from './agent-memory-settings';
import { tagStoredMessage } from './agent-context-compactor.helper';
import { REPORT_RULE } from './always-on/always-on-report';
import { windowNote } from './date-arithmetic';
import { editorContextNote } from './client-tools';
import { UNFINISHED_RUN_STATUSES, actionsOf, leaveOutRuns, unfinishedWakesNote } from './always-on/unfinished-wakes';
import { toolIdsOf } from './run-actions';
import { visitorSettingsNote } from './visitor-settings-note';

/**
 * How a save is written: a plain statement that is true now, dates resolved.
 * A film (2026-12-23) saved "On 23 December 2026, user said they fly to
 * Lisbon on 9 January; this likely means 9 January 2027, though the year
 * was not explicitly stated."
 */
export const PLAIN_SAVE_RULE =
  'Write it as a plain statement that is true now, with any relative or incomplete date resolved against today to a full date with its year ' +
  '("The user flies to Lisbon on 9 January 2027."): no narration of when or how it was said, and no hedging.';

/**
 * What the store_memory tool tells the model: when to save (every time it
 * learns something lasting, or only when the person asks it to remember
 * something), how to word it, and what never to save. The rules are
 * enforced too: every save is screened against them (AgentMemoryKeeper),
 * so this is guidance, not the guard.
 */
export function storeMemoryDescription(agent: Pick<Agent, 'memoryConfig'>): string {
  const s = memorySettings(agent.memoryConfig as AgentMemoryConfig);
  const when =
    s.save === 'asked'
      ? 'Save something to your memory, only when the person asks you to remember it.'
      : 'Save an important fact, preference, or piece of context to your memory for later conversations.';
  const what = `${when} ${PLAIN_SAVE_RULE}`;
  return s.neverSave.length ? `${what} Never save: ${s.neverSave.join('; ')}.` : what;
}

/**
 * The window a run's request names, worked out as dates for its model
 * (windowNote), with what that means for an item listed as new. Null when
 * the request names no window.
 */
export function requestWindowNote(input: unknown, now: Date): string | null {
  const request = input && typeof input === 'object' && 'message' in (input as Record<string, unknown>) ? (input as Record<string, unknown>).message : input;
  if (typeof request !== 'string' || !request.trim()) return null;
  const note = windowNote([request], now);
  return note ? `${note} Only an item whose own date is inside the window is new: list nothing dated before the window as new.` : null;
}


/**
 * What the model is told about tools that ask a person first on their own
 * (tool-approval-gate.service.ts, askFirstHit): the agent's ask-first list
 * on every run, and in `propose` mode every tool that changes something on
 * an always-on run. Without it the model called request_approval for a
 * comment and then the comment tool asked again: two approvals for one
 * action. Mirrors the gate's own rule; the gate still decides.
 */
export function askFirstNote(
  agent: Pick<Agent, 'alwaysOn'>,
  run: Pick<AgentRun, 'metadata'>,
  tools: Array<Pick<Tool, 'id' | 'name'> & { sideEffect?: string | null }>,
): string | null {
  const config = (agent as any).alwaysOn as { actMode?: string; askFirstToolIds?: string[] } | null | undefined;
  if (!config) return null;
  const listed = new Set(Array.isArray(config.askFirstToolIds) ? config.askFirstToolIds : []);
  const proposeHere = config.actMode !== 'act' && run.metadata?.triggerType === 'always_on';
  if (!listed.size && !proposeHere) return null;
  const names = tools
    .filter((t) => listed.has(t.id) || (proposeHere && t.sideEffect !== 'read'))
    .map((t) => t.name.replace(/[^a-zA-Z0-9_-]/g, '_'));
  const lines: string[] = [];
  if (proposeHere) lines.push('Every tool that changes something asks a person before it runs, on its own.');
  if (names.length) lines.push(`These tools ask a person before they run, on their own: ${names.join(', ')}.`);
  else if (!proposeHere) lines.push('Some of your tools ask a person before they run, on their own.');
  lines.push(
    'Call such a tool directly, with the exact arguments you mean: the run pauses until a person decides, and you get the result. ' +
      'Do not call request_approval for the same action first; that asks the person twice for one action.',
  );
  return `[ASKING FIRST]\n${lines.join('\n')}`;
}
/**
 * How many recent messages a run rebuilds its thread from by default.
 * Overridable per agent via modelConfig.historyMessageLimit.
 */
const DEFAULT_HISTORY_MESSAGES = 100;

// The date and time a run's model is told (common/utils/current-time.ts).
export { describeNow } from '../../common/utils/current-time';

@Injectable()
export class AgentRuntimeBuilders {
  constructor(
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    private readonly constraintsService: AgentConstraintsService,
  ) {}

  async buildMessages(
    agent: Agent,
    run: AgentRun,
    tools: Tool[],
    memoryContext: string,
    org?: Organization,
    options: { discover?: boolean; codeNamespaces?: string[] } = {},
  ): Promise<any[]> {
    const messages: any[] = [];

    // Build structured system prompt
    const parts: string[] = [];

    // [ORGANIZATION DEFAULTS] — org-level personality and rules
    const orgDefaults = org?.agentDefaults;
    if (orgDefaults?.personality || orgDefaults?.rules) {
      const orgParts: string[] = [];
      if (orgDefaults.personality) orgParts.push(orgDefaults.personality);
      if (orgDefaults.rules) orgParts.push(orgDefaults.rules);
      parts.push(`[ORGANIZATION DEFAULTS]\n${orgParts.join('\n')}`);
    }

    // [PERSONALITY] — agent-level personality, tone, boundaries
    if (agent.personality) {
      parts.push(`[PERSONALITY]\n${agent.personality}`);
    }

    // [COLLABORATION CONTEXT] — only if this run is part of a collaboration
    const collab = agent.collaboration;
    if (run.parentRunId || (collab?.strategy && collab?.participants?.length > 0)) {
      // This agent's own role, when it is one of the listed participants.
      const currentAgentRole = collab?.participants?.find(
        (p) => p.kind === 'agent' && p.agentId === agent.id,
      )?.role;
      // Same text a model participant is given (collaboration-participants.ts).
      const collabParts = buildCollaborationContext(collab, currentAgentRole);
      if (collabParts.length > 0) {
        parts.push(`[COLLABORATION CONTEXT]\n${collabParts.join('\n')}`);
      }
    }

    // [INSTRUCTIONS] — what to do
    parts.push(`[INSTRUCTIONS]\n${agent.instructions || 'You are a helpful autonomous agent.'}`);

    // [VISITOR SETTINGS] — what the web chat visitor set for themselves
    // (a travel time, a buffer), kept per visitor and given to every run.
    const visitorSettings = visitorSettingsNote(run);
    if (visitorSettings) parts.push(visitorSettings);

    // [ALREADY REPORTED — DO NOT LIST AGAIN] — right beside the task, for an
    // agent told not to repeat earlier reports: what its earlier answers
    // listed, the list its answer is checked against (alreadyReportedFor).
    // Under "Relevant memories", as bare ids after the prose, the model
    // re-listed items it was given (run fc270572).
    const alreadyReported = run.workingMemory?.alreadyReported;
    if (typeof alreadyReported === 'string' && alreadyReported.trim()) {
      parts.push(alreadyReported.trim());
    }

    // [REQUEST WINDOW] — the window the request names ("look back 30 days"),
    // as dates: the same window the answer check holds the answer to
    // (window-check.ts). Asked for 30 days on 2026-11-13, the model listed
    // a release of 2026-10-09 as new in every express run (dda8789a to
    // 66499415); told the dates, it compares two ISO dates instead of
    // counting days.
    const windowText = requestWindowNote(run.input, new Date());
    if (windowText) parts.push(`[REQUEST WINDOW]\n${windowText}`);

    // [ALWAYS ON] — a wake of the standing thread reports only what is worth
    // telling (always-on-report.ts): the rest is answered with the marker.
    if (run.metadata?.triggerType === 'always_on') {
      parts.push(`[ALWAYS ON]\nYou work in the background for your owner, who is not watching. ${REPORT_RULE}`);
    }

    // [EDITOR] — a run whose caller runs editor tools (the ACP server): where
    // the user works, said here rather than in their message (client-tools.ts).
    const editorNote = editorContextNote(run);
    if (editorNote) parts.push(editorNote);

    // [CURRENT TIME] is not written here: every model call of the run is
    // given it when it is made (`currentTime: true`, common/utils/current-time.ts),
    // in the organization's time zone.

    // [CONSTRAINTS] — hard rules learned from past failures (opt-in)
    if (agent.agentConfig?.constraints?.enabled && run.organizationId) {
      try {
        const rules = await this.constraintsService.listActiveRules(run.organizationId, agent.id);
        if (rules.length > 0) {
          parts.push(
            `[CONSTRAINTS]\nHard rules learned from past failures — never violate:\n${rules
              .map((r) => `- ${r}`)
              .join('\n')}`,
          );
        }
      } catch {
        /* constraints are best-effort; never block message building */
      }
    }

    // [MEMORY] — relevant memories
    if (memoryContext) {
      parts.push(`[RELEVANT MEMORIES]\nRelevant memories:${memoryContext}`);
    }

    // [TOOLS] — available tools. In discover mode (agent-tool-mode.ts) only the
    // tools offered in full are listed; the rest are found with search_tools.
    const toolLines: string[] = [];
    if (options.discover) {
      toolLines.push('- search_tools: Find the tools that fit what you need to do');
      toolLines.push("- get_tool: Get one tool's arguments and an example call");
      toolLines.push('- call_tool: Run a tool by name with its arguments');
      if (options.codeNamespaces) toolLines.push('- run_code: Run a short script that calls the tools');
    }
    if (tools.length > 0) {
      for (const tool of tools) {
        toolLines.push(`- ${tool.name}: ${tool.description || 'No description'}`);
      }
    }
    toolLines.push('- wait: Pause execution');
    toolLines.push('- ask_user: Ask user a question');
    toolLines.push('- request_approval: Pause for human approval before continuing (not for a tool that already asks first)');
    if (agent.memoryConfig?.enabled) {
      toolLines.push(`- store_memory: ${storeMemoryDescription(agent)}`);
      toolLines.push('- recall_memory: Search your memory');
      toolLines.push('- forget_memory: Delete something from your memory when asked to forget it');
    }
    parts.push(`[AVAILABLE TOOLS]\nYou have access to these tools:\n${toolLines.join('\n')}`);
    const askFirst = askFirstNote(agent, run, tools as any);
    if (askFirst) parts.push(askFirst);
    if (options.discover) {
      parts.push(
        '[FINDING TOOLS]\nMore tools are available than are listed here. Use search_tools to find the ones that fit, ' +
          'get_tool to see how to call one, and call_tool to run it.',
      );
    }
    if (options.codeNamespaces) {
      // Code mode: run_code, and the namespaces a script can call. The
      // functions themselves are found with search_tools and get_tool.
      parts.push(
        '[CODE]\nFor a job that needs several calls, a loop or filtering, write one script and run it with run_code. ' +
          'A script calls tools as functions in these namespaces (get_tool shows a tool\'s namespace, function and signature):\n' +
          (options.codeNamespaces.length ? options.codeNamespaces.map((n) => `- ${n}`).join('\n') : '- (none)'),
      );
    }

    const systemPrompt = parts.join('\n\n');

    messages.push({ role: 'system', content: systemPrompt });

    // Thread history: load from messages table.
    //
    // Bounded to the tail. This loaded the entire conversation on EVERY
    // step of EVERY run, and compaction -- the thing that folds an old
    // prefix into a summary -- is off unless the agent opts in. So the
    // default path re-materialized the whole message table for a
    // conversation that, in a hosted chat or a Slack channel, lives for
    // weeks. The provider eventually refuses on context length, but the
    // heap on the API pod gives out first, and the cost is paid per
    // step. Compaction still folds the prefix when it is on; this is
    // the floor under it when it is not.
    if (run.conversationId) {
      const historyLimit = (agent.modelConfig as any)?.historyMessageLimit ?? DEFAULT_HISTORY_MESSAGES;
      const recent = await this.messageRepository.find({
        where: { conversationId: run.conversationId },
        order: { createdAt: 'DESC' },
        take: historyLimit,
      });
      let conversationMessages = recent.reverse();
      // A standing thread: a wake that was cancelled or failed is left out,
      // with a short note in its place, so this wake starts on its own
      // trigger (always-on/unfinished-wakes.ts).
      if (run.metadata?.triggerType === 'always_on') {
        const unfinished = await this.unfinishedWakes(run, conversationMessages);
        if (unfinished.ids.size) conversationMessages = leaveOutRuns(conversationMessages, unfinished.ids);
        if (unfinished.note) messages[0] = { ...messages[0], content: `${messages[0].content}\n\n${unfinished.note}` };
      }
      for (const msg of conversationMessages) {
        // A message that came with files carries them as references after
        // its text; the model call resolves them (attached-files.ts).
        const msgObj: any = { role: msg.role, content: messageContentForModel(msg) };
        if (msg.toolCalls) {
          msgObj.toolCalls = msg.toolCalls;
        }
        if (msg.toolCallId) {
          msgObj.toolCallId = msg.toolCallId;
        }
        // A tool-call turn as the vendor returned it, sent back as it came.
        if (msg.toolCalls && msg.metadata?.providerContent) {
          msgObj.providerContent = msg.metadata.providerContent;
        }
        // Which stored message this is, for the compactor (not sent anywhere).
        tagStoredMessage(msgObj, msg);
        messages.push(msgObj);
      }
    }

    return messages;
  }

  /**
   * The runs of this standing thread, other than this one, whose messages are
   * in the window and that ended without finishing, with what each had done
   * (its tools that change something and ran). Best effort: on any failure
   * nothing is left out.
   */
  private async unfinishedWakes(
    run: AgentRun,
    history: Array<Pick<Message, 'runId'>>,
  ): Promise<{ ids: Set<string>; note: string | null }> {
    const none = { ids: new Set<string>(), note: null };
    const ids = [...new Set(history.map((m) => m.runId).filter((id): id is string => !!id && id !== run.id))];
    if (!ids.length) return none;
    try {
      const manager = this.messageRepository.manager;
      const ended = await manager.getRepository(AgentRun).find({
        where: { id: In(ids), status: In([...UNFINISHED_RUN_STATUSES]) },
        select: { id: true, status: true, createdAt: true, metadata: true, steps: true },
        order: { createdAt: 'ASC' },
      });
      if (!ended.length) return none;
      const toolIds = [...new Set(ended.flatMap((r) => toolIdsOf(r)))];
      const tools = toolIds.length
        ? await manager.getRepository(Tool).find({ where: { id: In(toolIds) }, select: { id: true, sideEffect: true } as any })
        : [];
      const readOnly = new Set(tools.filter((t) => (t as any).sideEffect === 'read').map((t) => t.id));
      // A tool of the agent's that is not read-only (a deleted one counts:
      // better named than done twice). Built-ins (wait, memory) carry no id.
      const isAction = (toolId: string | undefined) => !!toolId && !readOnly.has(toolId);
      const note = unfinishedWakesNote(ended.map((r) => ({ ...r, actions: actionsOf(r, isAction) })));
      return { ids: new Set(ended.map((r) => r.id)), note };
    } catch {
      return none;
    }
  }

  /**
   * Build tool definitions for the LLM (user tools + built-in tools)
   */
  buildToolDefinitions(tools: Tool[], agent: Agent): Array<{ name: string; description: string; parameters: Record<string, any> }> {
    const defs: Array<{ name: string; description: string; parameters: Record<string, any> }> = [];

    // User-defined tools
    for (const tool of tools) {
      defs.push({
        name: tool.name.replace(/[^a-zA-Z0-9_-]/g, '_'),
        description: tool.description || '',
        parameters: tool.parameters || { type: 'object', properties: {} },
      });
    }

    // Built-in tools
    defs.push(BUILT_IN_TOOLS.wait);
    // A read-only run (an explorer's, read-only-run.ts) has no person to ask.
    if (!agent.agentConfig?.readOnly) {
      defs.push(BUILT_IN_TOOLS.ask_user);
      defs.push(BUILT_IN_TOOLS.request_approval);
    }
    if (agent.memoryConfig?.enabled) {
      defs.push({ ...BUILT_IN_TOOLS.store_memory, description: storeMemoryDescription(agent) });
      defs.push(BUILT_IN_TOOLS.recall_memory);
      defs.push(BUILT_IN_TOOLS.forget_memory);
    }

    // Agent creation and invocation tools (only when canCreateAgents is enabled)
    if (agent.agentConfig?.canCreateAgents) {
      defs.push({
        name: 'create_agent',
        description: 'Create a temporary specialist agent for a specific task. The agent will be automatically cleaned up after your run completes.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Name for the temporary agent' },
            instructions: { type: 'string', description: 'What this agent should do' },
            personality: { type: 'string', description: 'Personality and style of this agent' },
            toolIds: { type: 'array', items: { type: 'string' }, description: 'Tool IDs this agent can use (from your available tools)' },
          },
          required: ['name', 'instructions'],
        },
      });
      defs.push({
        name: 'invoke_agent',
        description: 'Run an agent (existing or temporary) with the given input and wait for its response.',
        parameters: {
          type: 'object',
          properties: {
            agentId: { type: 'string', description: 'ID of the agent to invoke' },
            input: { type: 'string', description: 'Input message for the agent' },
          },
          required: ['agentId', 'input'],
        },
      });
    }

    return defs;
  }

  /**
   * Wait for a run to complete (polling).
   */
}
