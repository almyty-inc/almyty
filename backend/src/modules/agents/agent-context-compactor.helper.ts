import { replyText } from '../llm-providers/reply-text';
import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Costs, spentCosts } from '../../common/money';

import { AgentRun } from '../../entities/agent-run.entity';
import { UNFINISHED_RUN_STATUSES } from './always-on/unfinished-wakes';
import { LlmProvidersService } from '../llm-providers/llm-providers.service';
import type { ExecutionPrincipal } from '../../common/authorization/execution-access.service';

/**
 * Per-agent context-compaction config (lives in `agent.modelConfig.compaction`,
 * a JSON column — no migration). Disabled unless `enabled` is true, so existing
 * runs are unaffected until an agent opts in.
 */
export interface CompactionConfig {
  enabled?: boolean;
  /** Token budget for the assembled context. Over this, the old prefix is compacted. Default 12000. */
  maxContextTokens?: number;
  /** Minimum most-recent messages always kept verbatim. Default 8. */
  keepRecentMessages?: number;
  /** 'summarize' (LLM) condenses the prefix; 'truncate' drops it with a count note. Default 'summarize'. */
  strategy?: 'summarize' | 'truncate';
  /** Provider/model for the summary call. Defaults to the agent's own provider. */
  providerId?: string;
  model?: string;
  /**
   * Cut a tool result from an earlier run of the conversation to this many
   * characters (this run's own results stay whole). Off unless set; an
   * always-on standing thread uses 2000 (ALWAYS_ON_COMPACTION).
   */
  earlierToolResultChars?: number;
  /**
   * Whether a tool call changes something (a side-effecting action), for the
   * list of actions already taken that compaction keeps (actionsTaken). Set
   * per step by the caller from the run's tools; not part of the stored
   * config. Absent: every call but the built-ins that only read or wait.
   */
  isAction?: (toolName: string, args: Record<string, any>) => boolean;
}

/**
 * One side-effecting tool call the run already made, kept word for word
 * when compaction folds it into the summary: a summary can lose "already
 * posted the comment", and a trial agent then labelled the issue and
 * drafted the comment again after its context went from 28 to 9 messages.
 */
export interface TakenAction {
  tool: string;
  /** Its key arguments, short: `owner=almyty-inc, issue_number=1, body="Thanks for…"`. */
  args: string;
  /** What it returned that names the result (an id, a number, a URL), when it did. */
  result?: string;
  failed?: boolean;
}

/** Most actions kept; the oldest go first. */
const MAX_TAKEN_ACTIONS = 40;

/** Built-ins that do not change anything outside the run. */
const NOT_ACTIONS = new Set(['wait', 'ask_user', 'request_approval', 'recall_memory', 'store_memory', 'forget_memory', 'search_tools', 'get_tool', 'list_tools']);

/**
 * Which calls change something, from the run's tools: a tool marked
 * read-only does not; any other tool does; a name that is not one of the
 * tools is a built-in, and counts unless it only reads or waits.
 */
export function actionPredicate(tools: Array<{ name: string; sideEffect?: string | null }>): NonNullable<CompactionConfig['isAction']> {
  const byName = new Map<string, string | null | undefined>();
  for (const t of tools) {
    byName.set(t.name, t.sideEffect);
    byName.set(t.name.replace(/[^a-zA-Z0-9_-]/g, '_'), t.sideEffect);
  }
  return (name) => (byName.has(name) ? byName.get(name) !== 'read' : !NOT_ACTIONS.has(name) && name !== 'run_code');
}

function parseMaybeJson(value: unknown): any {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function shortValue(v: unknown): string {
  const s = typeof v === 'string' ? v : String(v);
  const one = s.replace(/\s+/g, ' ').trim();
  const cut = one.length > 60 ? `${one.slice(0, 57)}…` : one;
  return typeof v === 'string' && (cut !== s || /[\s,=]/.test(cut)) ? `"${cut}"` : cut;
}

/** A call's arguments as a short line: its plain values, to two levels (`body.title=…`), at most eight. */
export function keyArguments(args: unknown): string {
  const out: string[] = [];
  const walk = (value: unknown, prefix: string, depth: number) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (out.length >= 8 || k.startsWith('_')) continue;
      const name = prefix ? `${prefix}.${k}` : k;
      if (v === null || v === undefined || v === '') continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out.push(`${name}=${shortValue(v)}`);
      else if (Array.isArray(v)) {
        if (v.length && v.every((x) => typeof x === 'string' || typeof x === 'number')) out.push(`${name}=[${v.slice(0, 5).map(shortValue).join(', ')}${v.length > 5 ? ', …' : ''}]`);
      } else if (depth < 2) walk(v, name, depth + 1);
    }
  };
  walk(args, '', 1);
  return out.join(', ');
}

/** What a result names it by: an id, a number, a URL, from the top level or `data`. */
function resultName(content: unknown): { result?: string; failed?: boolean } {
  const parsed = parseMaybeJson(content);
  if (!parsed || typeof parsed !== 'object') {
    const text = typeof content === 'string' ? content : '';
    return /^\s*(error|failed)\b/i.test(text) ? { failed: true } : {};
  }
  const failed = parsed.success === false || (typeof parsed.error === 'string' && parsed.error.length > 0);
  const found: string[] = [];
  for (const at of [parsed, parsed.data, parsed.result]) {
    if (!at || typeof at !== 'object' || Array.isArray(at)) continue;
    for (const key of ['id', 'number', 'html_url', 'url', 'key', 'name']) {
      const v = at[key];
      if ((typeof v === 'string' || typeof v === 'number') && String(v).length <= 200 && !found.some((f) => f.startsWith(`${key} `))) found.push(`${key} ${v}`);
    }
    if (found.length) break;
  }
  return { ...(found.length ? { result: found.slice(0, 3).join(', ') } : {}), ...(failed ? { failed: true } : {}) };
}

/**
 * The side-effecting tool calls in these messages, with what each returned
 * (the tool message answering it). Messages stored before `since` (an
 * earlier run of the thread) are left out: the list is this run's.
 */
export function actionsTaken(
  messages: any[],
  isAction: CompactionConfig['isAction'],
  since?: Date | string,
): TakenAction[] {
  const from = since ? new Date(since).toISOString() : null;
  const results = new Map<string, unknown>();
  for (const m of messages) if (m?.role === 'tool' && m.toolCallId) results.set(String(m.toolCallId), m.content);
  const out: TakenAction[] = [];
  for (const m of messages) {
    if (m?.role !== 'assistant' || !Array.isArray(m.toolCalls)) continue;
    const at = m[MESSAGE_AT];
    if (from && typeof at === 'string' && at < from) continue;
    for (const call of m.toolCalls) {
      const name = typeof call?.name === 'string' ? call.name : '';
      if (!name) continue;
      const rawArgs = parseMaybeJson(call.parameters ?? call.arguments ?? call.input ?? {});
      const args = rawArgs && typeof rawArgs === 'object' ? (rawArgs as Record<string, any>) : {};
      // A tool run through call_tool is named by the tool it runs.
      const tool = name === 'call_tool' && typeof args.name === 'string' ? args.name : name;
      const toolArgs = name === 'call_tool' ? parseMaybeJson(args.arguments ?? args.args ?? {}) : args;
      const counts = isAction ? isAction(tool, toolArgs ?? {}) : !NOT_ACTIONS.has(tool) && name !== 'run_code';
      if (!counts) continue;
      const answer = call.id !== undefined && results.has(String(call.id)) ? results.get(String(call.id)) : call.result ?? (call.error ? `Error: ${call.error}` : undefined);
      out.push({ tool, args: keyArguments(toolArgs), ...(answer !== undefined ? resultName(answer) : {}) });
    }
  }
  return out;
}

/** The kept actions as the section the model reads, beside the summary. */
export function takenActionsSection(actions: TakenAction[] | undefined): string {
  if (!actions?.length) return '';
  const lines = actions.map((a) => {
    const outcome = a.failed ? ' -> failed' : a.result ? ` -> ${a.result}` : ' -> done';
    return `- ${a.tool}(${a.args})${outcome}`;
  });
  return (
    `[ACTIONS ALREADY TAKEN IN THIS RUN]\n` +
    `Earlier in this run you already did these; they happened and must not be done again ` +
    `(a failed one may be retried if it still needs doing):\n${lines.join('\n')}`
  );
}

/**
 * Cached, incrementally-grown summary of the conversation prefix.
 *
 * The history handed in is the conversation's newest messages
 * (agent-runtime-builders.ts loads the last 100), so in a long conversation it
 * slides forward with every step. Where the summary ends is therefore found
 * again each step from the messages either side of that edge (`lastKey`,
 * `nextKey`), never from a count.
 */
export interface ContextSummaryCache {
  /**
   * Where the summary ended in the window of the step that last compacted:
   * an index into THAT step's window. Not comparable across steps (the
   * window moves under it); read `foldedTotal` to see whether more was folded.
   */
  coveredCount: number;
  text: string;
  /** The last message the summary covers. */
  lastKey?: string;
  /** The first message after the summary. */
  nextKey?: string;
  /** How many messages have been folded into `text` over the run, and the runs of the conversation it was carried from (carriedContextSummary). Only grows. */
  foldedTotal?: number;
  /** This run's side-effecting calls folded so far (actionsTaken), shown verbatim beside the summary. */
  actions?: TakenAction[];
  /** The run `actions` belong to: a summary carried into the next run of the thread carries no actions. */
  actionsRunId?: string;
}

export interface CompactionResult {
  messages: any[];
  cost: number;
  /** What summarizing spent, per currency (common/money.ts). */
  costs?: Costs;
  tokens: number;
  /** A summary is in the context (folded this step or earlier). */
  compacted: boolean;
  /** Messages newly folded into the summary this call; 0 when the cached summary was reused. */
  folded: number;
  /** The model that wrote the summary this call, when one was asked. */
  model?: string;
}

/**
 * The stored message a history entry was built from. AgentRuntimeBuilders
 * puts these on each entry as non-enumerable properties, so they never
 * reach a provider, which is sent the entries as they are.
 */
const MESSAGE_ID = 'messageId';
const MESSAGE_AT = 'messageAt';

export function tagStoredMessage(entry: Record<string, any>, message: { id?: string; createdAt?: Date | string | null }): void {
  if (message.id) Object.defineProperty(entry, MESSAGE_ID, { value: String(message.id), enumerable: false });
  if (message.createdAt) {
    Object.defineProperty(entry, MESSAGE_AT, { value: new Date(message.createdAt).toISOString(), enumerable: false });
  }
}

/**
 * A message's identity for finding it again: the stored message's id when
 * the entry carries one (two messages with the same text stay apart, and a
 * cut tool result is still the same message), else a hash of what it says
 * (tool calls and results carry unique ids).
 */
function messageKey(m: any): string {
  const id = m?.[MESSAGE_ID];
  if (typeof id === 'string') return `id:${id}`;
  const content = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
  const calls = m?.toolCalls ? JSON.stringify(m.toolCalls) : '';
  return createHash('sha256').update(`${m?.role}\u0000${m?.toolCallId ?? ''}\u0000${calls}\u0000${content}`).digest('hex');
}

/**
 * A tool result an earlier run of the conversation got, cut to `limit`
 * characters. The run that called the tool read all of it and answered
 * from it; sent whole again on every step of every later run (an always-on
 * agent's last inbox listing, on each of the next wake's calls) it was most
 * of what those calls cost. This run's own results are never cut.
 */
function clipEarlierToolResults(history: any[], runStartedAt: Date | string | undefined, limit: number | undefined): any[] {
  if (!limit || limit <= 0 || !runStartedAt) return history;
  const since = new Date(runStartedAt).toISOString();
  return history.map((entry) => {
    const at = entry?.[MESSAGE_AT];
    if (entry?.role !== 'tool' || typeof entry.content !== 'string' || entry.content.length <= limit) return entry;
    if (typeof at !== 'string' || at >= since) return entry;
    const clipped = {
      ...entry,
      content: `${entry.content.slice(0, limit)}\n[cut: ${entry.content.length - limit} more characters of an earlier tool result]`,
    };
    tagStoredMessage(clipped, { id: entry[MESSAGE_ID], createdAt: at });
    return clipped;
  });
}

/**
 * The summary an earlier run of the same conversation left, for a run that
 * has none yet. A standing thread (always on) or a chat is one run per
 * turn; each run started with no summary, so its first step summarized the
 * whole history window again -- most of the tokens a wake that only looked
 * at the inbox spent. Where it ends is found in the new run's window the
 * same way a later step finds it (locate). Only a summary that names that
 * edge is carried: a bare count means nothing in another run's window.
 *
 * Never one a run that was cancelled or failed left: it summarizes that
 * run's unfinished plan ("review #26, not posted yet"), which the next wake
 * then picked up as its own (always-on/unfinished-wakes.ts).
 */
export async function carriedContextSummary(
  runs: { find(options: any): Promise<Array<Pick<AgentRun, 'id' | 'workingMemory'> & { status?: AgentRun['status'] }>> },
  run: Pick<AgentRun, 'id' | 'conversationId' | 'workingMemory'>,
): Promise<ContextSummaryCache | null> {
  if (!run.conversationId || run.workingMemory?.contextSummary) return null;
  const earlier = await runs.find({
    where: { conversationId: run.conversationId },
    order: { createdAt: 'DESC' },
    take: 5,
    select: { id: true, status: true, workingMemory: true },
  });
  for (const r of earlier) {
    if (r.id === run.id) continue;
    if (r.status && UNFINISHED_RUN_STATUSES.includes(r.status)) continue;
    const summary = r.workingMemory?.contextSummary as ContextSummaryCache | undefined;
    if (summary?.nextKey && summary.text) return summary;
  }
  return null;
}

/**
 * What an always-on standing thread is compacted with, under the agent's own
 * `modelConfig.compaction`: a wake reads the last listing it needs again,
 * so an earlier wake's tool results are cut (see clipEarlierToolResults).
 */
export const ALWAYS_ON_COMPACTION: CompactionConfig = { earlierToolResultChars: 2000 };

const DEFAULTS = {
  maxContextTokens: 12000,
  keepRecentMessages: 8,
  strategy: 'summarize' as const,
};

@Injectable()
export class AgentContextCompactor {
  private readonly logger = new Logger(AgentContextCompactor.name);

  constructor(private readonly llm: LlmProvidersService) {}

  /**
   * Compact an assembled message array (`[system, ...history]`) when it exceeds
   * the token budget. The old prefix is folded into the system message (as a
   * summary section — provider-safe, no mid-array role surprises) while a
   * verbatim recent tail is preserved. The summary is cached on
   * `run.workingMemory.contextSummary` and grown incrementally, so the LLM is
   * only called when the context actually crosses the budget again.
   *
   * Never throws: on a summarizer error it falls back to a truncation note so a
   * compaction failure can't wedge the run. Returns the (possibly unchanged)
   * messages plus any cost/tokens spent summarizing.
   */
  async compact(
    messages: any[],
    run: AgentRun,
    config: CompactionConfig,
    organizationId: string,
    /** Who the summarizer call acts as: the run's principal (see LlmChatHelper.chat). */
    userId?: string | ExecutionPrincipal,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const noop = { messages, cost: 0, tokens: 0, compacted: false, folded: 0 };
    if (!config?.enabled || messages.length < 2) return noop;

    const budget = config.maxContextTokens ?? DEFAULTS.maxContextTokens;
    const keepRecent = Math.max(1, config.keepRecentMessages ?? DEFAULTS.keepRecentMessages);
    const strategy = config.strategy ?? DEFAULTS.strategy;

    const system = messages[0];
    const history = clipEarlierToolResults(messages.slice(1), run.createdAt, config.earlierToolResultChars);

    let cache: ContextSummaryCache = run.workingMemory?.contextSummary ?? {
      coveredCount: 0,
      text: '',
    };
    // Where the summary ends in this step's window (locate).
    if (cache.nextKey) cache = { ...cache, coveredCount: this.locate(history, cache) };
    // Guard against a stale cache that claims to cover more than exists.
    if (cache.coveredCount > history.length) cache = { coveredCount: 0, text: '' };

    const render = (c: ContextSummaryCache) => {
      const taken = c.actionsRunId === run.id ? takenActionsSection(c.actions) : '';
      const extra = [c.text ? `[EARLIER CONVERSATION SUMMARY]\n${c.text}` : '', taken].filter(Boolean).join('\n\n');
      const sys = extra ? { ...system, content: `${system.content}\n\n${extra}` } : system;
      return [sys, ...history.slice(c.coveredCount)];
    };

    let current = render(cache);
    if (this.estimateTokens(current) <= budget) {
      return { messages: current, cost: 0, tokens: 0, compacted: !!cache.text, folded: 0 };
    }

    // Over budget: advance the covered boundary to a pair-safe point that keeps
    // at least `keepRecent` messages in the verbatim tail.
    const target = history.length - keepRecent;
    const boundary = this.safeBoundary(history, target);
    if (boundary <= cache.coveredCount) {
      // Can't compact further (the tail alone exceeds the budget). Best effort.
      return { messages: current, cost: 0, tokens: 0, compacted: !!cache.text, folded: 0 };
    }

    const toCompact = history.slice(cache.coveredCount, boundary);
    const foldedTotal = (cache.foldedTotal ?? 0) + toCompact.length;
    // Summarize returns ONE summary with the prior one merged in (its prompt
    // says so), so it replaces the text; appending it repeated the prior
    // summary on every compaction, and a standing thread's summary, carried
    // from wake to wake, grew without end. Truncation keeps one running count.
    let newText: string;
    let cost = 0;
    let costs: Costs = {};
    let tokens = 0;
    let model: string | undefined;

    if (strategy === 'truncate') {
      newText = `[${foldedTotal} earlier message(s) omitted]`;
    } else {
      try {
        const summary = await this.summarize(
          cache.text,
          toCompact,
          config,
          organizationId,
          userId,
          signal,
        );
        newText = summary.text;
        cost = summary.cost;
        costs = summary.costs;
        tokens = summary.tokens;
        model = summary.model;
      } catch (err: any) {
        this.logger.warn(
          `Context summarization failed for run ${run.id}; falling back to truncation: ${err?.message}`,
        );
        const note = `[${toCompact.length} earlier message(s) omitted]`;
        newText = cache.text ? `${cache.text}\n${note}` : note;
      }
    }

    // The side-effecting calls being folded are kept word for word, not left
    // to the summary: the model must not do them again.
    const earlier = cache.actionsRunId === run.id ? cache.actions ?? [] : [];
    const actions = [...earlier, ...actionsTaken(toCompact, config.isAction, run.createdAt)].slice(-MAX_TAKEN_ACTIONS);
    const newCache: ContextSummaryCache = {
      coveredCount: boundary,
      text: newText,
      lastKey: messageKey(history[boundary - 1]),
      nextKey: messageKey(history[boundary]),
      foldedTotal,
      ...(actions.length ? { actions, actionsRunId: run.id } : {}),
    };
    run.workingMemory = { ...(run.workingMemory || {}), contextSummary: newCache };

    return { messages: render(newCache), cost, costs, tokens, compacted: true, folded: toCompact.length, ...(model ? { model } : {}) };
  }

  /**
   * Where the summary ends in this step's window: the index of the first
   * message it does not cover. Every fallback errs toward folding a message
   * the summary may already hold (the summarizer merges it into the prior
   * summary) rather than skipping one that is in neither summary nor tail.
   *
   * 1. The message after the summary, right behind the last one it covers:
   *    unambiguous even when the same text recurs (two "ok"s, a repeated wake).
   * 2. The last covered message is there but its successor is not (edited or
   *    removed since): the summary ends right after it.
   * 3. Only the message after the summary is there: the last covered one slid
   *    out of the front of the window (or was removed).
   * 4. Neither: the window has moved past the whole summary, so every message
   *    in it is new.
   */
  private locate(history: any[], cache: ContextSummaryCache): number {
    const keys = history.map(messageKey);
    if (cache.lastKey) {
      for (let i = 1; i < keys.length; i++) {
        if (keys[i] === cache.nextKey && keys[i - 1] === cache.lastKey) return i;
      }
      const last = keys.indexOf(cache.lastKey);
      if (last >= 0) return last + 1;
    }
    return Math.max(0, keys.indexOf(cache.nextKey!));
  }

  /**
   * Pick the largest index <= `target` that is a clean turn boundary — a `user`
   * or `assistant` message — so the verbatim tail never starts with an orphan
   * tool-result whose tool_call was summarized away. Scans backward from
   * `target`; returns 0 if no safe boundary exists (caller then no-ops).
   */
  private safeBoundary(history: any[], target: number): number {
    for (let i = Math.min(target, history.length - 1); i > 0; i--) {
      const role = history[i]?.role;
      if (role === 'user' || role === 'assistant') return i;
    }
    return 0;
  }

  /** Rough token estimate (~4 chars/token) over the message contents. */
  private estimateTokens(messages: any[]): number {
    let chars = 0;
    for (const m of messages) {
      const c = m?.content;
      chars += (typeof c === 'string' ? c : JSON.stringify(c ?? '')).length;
      if (m?.toolCalls) chars += JSON.stringify(m.toolCalls).length;
    }
    return Math.ceil(chars / 4);
  }

  private async summarize(
    priorSummary: string,
    toCompact: any[],
    config: CompactionConfig,
    organizationId: string,
    userId: string | ExecutionPrincipal | undefined,
    signal?: AbortSignal,
  ): Promise<{ text: string; cost: number; costs: Costs; tokens: number; model?: string }> {
    const providerId = config.providerId;
    if (!providerId) {
      throw new Error('compaction has no providerId (and agent provider was not supplied)');
    }

    const systemPrompt =
      `You compact an AI agent's conversation transcript into dense working memory. ` +
      `Preserve: the task/goal, decisions made, tool calls and their key results, facts ` +
      `discovered, constraints, and any open threads. Drop pleasantries and verbatim ` +
      `boilerplate. Output prose or terse bullets, no preamble. If a prior summary is given, ` +
      `merge the new messages into it and return ONE updated summary.`;

    const transcript = toCompact
      .map((m) => {
        const role = m?.role ?? 'unknown';
        const content =
          typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
        const tc = m?.toolCalls ? ` toolCalls=${JSON.stringify(m.toolCalls)}` : '';
        return `${role}: ${content}${tc}`;
      })
      .join('\n');

    const userPrompt =
      (priorSummary ? `PRIOR SUMMARY:\n${priorSummary}\n\n` : '') +
      `NEW MESSAGES TO FOLD IN:\n${transcript}`;

    const response = await this.llm.chat(
      providerId,
      {
        messages: [
          { role: 'system' as any, content: systemPrompt },
          { role: 'user' as any, content: userPrompt },
        ],
        model: config.model,
        temperature: 0,
        signal,
        // A summary that keeps "yesterday" needs to know which day that was.
        currentTime: true,
      },
      organizationId,
      userId,
    );

    const text = replyText(response?.message?.content).trim() || priorSummary || '[summary unavailable]';
    // The model that answered: the routed card, else the one asked for (the provider's default when none was).
    const model = response?.routing?.vendorModelId || response?.model || config.model || undefined;
    return { text, cost: response?.cost || 0, costs: spentCosts(response), tokens: response?.usage?.totalTokens || 0, ...(model ? { model } : {}) };
  }
}
