import type { Agent } from '../../entities/agent.entity';
import type { AgentRun } from '../../entities/agent-run.entity';
import type { ChatRequest } from '../llm-providers/llm-providers.service';
import type { MemoryItem, Provenance, RankedItem, ScopeRef, Tier } from '../memory/canonical/canonical.types';
import type { PutInput } from '../memory/canonical/dto/canonical-memory.dto';
import { legacyTypeToTier, type AgentRuntimeService } from './agent-runtime.service';
import type { AutonomousStrategyRunner } from './autonomous-strategy.runner';
import type { ModelRoleCall, Team } from './autonomous-team';
import { stampOf } from './autonomous-team';
import {
  NATIVE_MEMORY_ACCOUNT,
  type AgentMemoryConfig,
  type MemorySettings,
  memoryScopeFor,
  memorySettings,
  retentionSeconds,
} from './agent-memory-settings';
import { runMayWriteSharedMemory } from './memory-autosave.policy';
import { principalOfRun } from '../../common/authorization/execution-access.service';
import type { AgentAccountUse } from '../memory/canonical/memory-accounts.service';
import type { EarlierItem } from './answer-checks';
import { Costs, addCosts, costsOf, subtractCosts } from '../../common/money';
import { newMemories, sameMemory } from '../memory/canonical/memory-dedupe.helper';
import { recallForAgent, visibleToAgent } from './memory-recall-scope';

/** The most facts one run adds. */
export const FACTS_PER_RUN_MAX = 5;

/** The most memories one forget_memory call deletes. */
export const FORGET_MAX = 5;

/** What kind of memory a store_memory call says it saves; the tool's own enum. */
export const MEMORY_KINDS = ['fact', 'preference', 'context', 'episode', 'instruction'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

/** The kind a store_memory call asked for, or undefined for none or one outside the enum. */
export function memoryKindOf(value: unknown): MemoryKind | undefined {
  return typeof value === 'string' && (MEMORY_KINDS as readonly string[]).includes(value) ? (value as MemoryKind) : undefined;
}

/** What the screening call answers when nothing may be kept. */
const NOTHING = 'NOTHING';

const asText = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

/**
 * What a person wrote on this run, for the facts and conversation saves.
 * A run someone started carries their words as its input. An always-on
 * run's input is the wake prompt the system wrote; the only person's words
 * in it are the owner's messages, which the run carries in
 * `metadata.personWords` (AlwaysOnService). '' when nobody wrote anything.
 */
export function personWordsOf(run: Pick<AgentRun, 'input' | 'metadata'>): string {
  if (run.metadata?.triggerType === 'always_on') {
    const words = run.metadata?.personWords;
    if (!Array.isArray(words)) return '';
    return words
      .filter((w: unknown): w is string => typeof w === 'string' && w.trim().length > 0)
      .map((w: string) => w.trim())
      .join('\n\n');
  }
  return inputWords(run.input);
}

/**
 * A run's input as the person wrote it: a run started with `{ message }`
 * is the message, not its JSON, so a saved conversation reads
 * "Person: Sites: ..." rather than `Person: {"message":"Sites: ..."}`.
 * Any other shape is kept whole, as JSON.
 */
export function inputWords(input: unknown): string {
  if (typeof input === 'string') return input.trim();
  if (input && typeof input === 'object' && typeof (input as { message?: unknown }).message === 'string') {
    return (input as { message: string }).message.trim();
  }
  return asText(input).trim();
}

function rulesBlock(rules: string[]): string {
  return rules.map((r) => `- ${r}`).join('\n');
}

function numberedBlock(items: string[]): string {
  return items.map((r, i) => `${i + 1}. ${r}`).join('\n');
}

export function screenPrompt(rules: string[]): string {
  return (
    'You check text before an assistant saves it to its memory. Remove everything the rules below cover, ' +
    'and return the rest exactly as it was, with nothing added. If nothing is left, answer with the single word ' +
    `${NOTHING}.\n\nNever save:\n${rulesBlock(rules)}`
  );
}

/**
 * How a fact is written: plainly and resolved. A film (2026-12-23) saved
 * "On 23 December 2026, user said they fly to Lisbon on 9 January; this
 * likely means 9 January 2027, though the year was not explicitly stated."
 * instead of "The user flies to Lisbon on 9 January 2027."
 */
export function plainFactRule(today: Date = new Date()): string {
  return (
    `Today is ${today.toISOString().slice(0, 10)}. State each fact plainly, as it is true now: ` +
    '"The user flies to Lisbon on 9 January 2027.", never "On 23 December the user said they fly to Lisbon on 9 January". ' +
    'Resolve a relative or incomplete date (tomorrow, next Friday, 9 January) against today into a full date with its year. ' +
    'No narration about when or how it was said, and no hedging ("likely", "probably", "though not stated").'
  );
}

export function factsPrompt(rules: string[], known: string[] = [], today: Date = new Date()): string {
  return (
    'You pick out what is worth remembering from one exchange between a person and an assistant: lasting facts, ' +
    'preferences and decisions that would help in a later conversation. Each fact is one short sentence that makes ' +
    'sense on its own and keeps the specifics: names, ids, versions, dates and numbers. ' +
    `${plainFactRule(today)} ` +
    'a guess or a conclusion the exchange does not back. ' +
    'Never keep the state of a tool, a service or a call as a fact: an error, a timeout, an outage, a rate limit, ' +
    'a search that failed or found nothing, or what the assistant could not do. It was true for a moment, and a later ' +
    `conversation would read it as lasting. Answer with JSON only: {"facts": ["..."]}, at most ${FACTS_PER_RUN_MAX} facts, or {"facts": []} ` +
    'when nothing is worth keeping.' +
    (known.length
      ? `\n\nThe assistant remembers these already:\n${numberedBlock(known)}\n` +
        'Never return one of them in "facts", or the same thing in other words; return only what is new. ' +
        'Instead, put in "known" the number of each remembered item this exchange states, by the person or in the ' +
        'answer, that you would have returned were it new: {"facts": [...], "known": [1, 2]}. ' +
        'Leave out a remembered item the exchange does not state.'
      : '') +
    (rules.length ? `\n\nNever include anything these rules cover:\n${rulesBlock(rules)}` : '')
  );
}

/**
 * Whether the answer a run finished with failed its verification: the last
 * verdict on the answer (not a mid-run advisory one) is not a pass. The
 * panel ran out of revisions with its checks still failing, and the run
 * completed with an answer the checks refuted.
 */
export function verificationFailed(run: Pick<AgentRun, 'steps' | 'metadata'>): boolean {
  // A cascade's failed draft is not the answer: the stronger model answered
  // instead (escalateTo), so that verdict says nothing about what was kept.
  const verdicts = (run.steps ?? []).filter((st) => st?.type === 'verify' && st.output?.advisory !== true && !st.output?.escalateTo);
  const last = verdicts[verdicts.length - 1];
  if (last) return last.output?.verdict !== 'pass';
  const meta = run.metadata?.verify?.verdict;
  return typeof meta === 'string' && meta !== 'pass';
}

/**
 * The tools of the agent the run called that never returned a result:
 * every call of each errored. A tool the agent has (a `toolId` on the
 * step) is what the answer draws on; the built-in memory and agent tools
 * are not. An answer that says "the search timed out" can pass its check
 * (it is honest) and still leave nothing worth remembering: the facts
 * saved from runs 6c7bd4a5 and b8cc6429 were "the assistant experienced a
 * server timeout error".
 */
export function failedTools(run: Pick<AgentRun, 'steps'>): string[] {
  const calls = new Map<string, { name: string; ok: boolean }>();
  for (const step of run.steps ?? []) {
    if (step?.type !== 'tool_call' || !step.input?.toolId) continue;
    const id = String(step.input.toolId);
    const seen = calls.get(id) ?? { name: String(step.input.tool ?? step.input.toolName ?? id), ok: false };
    if (!step.error) seen.ok = true;
    calls.set(id, seen);
  }
  return Array.from(calls.values())
    .filter((c) => !c.ok)
    .map((c) => c.name);
}

/** A facts call's answer as JSON, or null when it is not JSON. */
function factsAnswer(content: string): any {
  const text = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** The facts in a facts call's answer; [] when it is not the asked-for shape. */
export function parseFacts(content: string): string[] {
  const parsed = factsAnswer(content);
  if (!Array.isArray(parsed?.facts)) return [];
  return parsed.facts
    .filter((f: unknown): f is string => typeof f === 'string' && f.trim().length > 0)
    .map((f: string) => f.trim())
    .slice(0, FACTS_PER_RUN_MAX);
}

/**
 * Which of the `known` memories a facts call's answer says the exchange
 * stated again (its "known" numbers, 1-based), as indexes into `known`.
 * The call is told not to return what is remembered already, so these are
 * the only trace of a fact it left out for that reason: they are what the
 * save step reports as already known. A number outside the list is not one.
 */
export function restatedKnown(content: string, known: string[]): number[] {
  const parsed = factsAnswer(content);
  if (!Array.isArray(parsed?.known)) return [];
  const out = new Set<number>();
  for (const n of parsed.known) {
    const i = typeof n === 'number' || (typeof n === 'string' && /^\d+$/.test(n.trim())) ? Number(n) : NaN;
    if (Number.isInteger(i) && i >= 1 && i <= known.length) out.add(i - 1);
  }
  return [...out].sort((a, b) => a - b);
}

/** A store_memory save held on the run until it completes (AgentMemoryKeeper.store). */
export interface PendingMemory {
  content: string;
  tags: string[];
  kind?: MemoryKind;
}

/** The saves a run holds, as a fresh array. */
export function pendingMemoriesOf(run: Pick<AgentRun, 'workingMemory'>): PendingMemory[] {
  const held = run.workingMemory?.pendingMemories;
  return Array.isArray(held) ? held.filter((p: any) => p && typeof p.content === 'string') : [];
}

/**
 * The memories a run was given (recallAtStart, and recall_memory calls
 * after it), as text: kept already, so neither the model's save nor the
 * run's facts write them again, and recall_memory does not hand them back.
 */
export function recalledMemoriesOf(run: Pick<AgentRun, 'workingMemory'>): string[] {
  const texts = run.workingMemory?.memoryRecall?.texts;
  const atStart = Array.isArray(texts) ? texts.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0) : [];
  return [...atStart, ...recalledByToolOf(run)];
}

/** What recall_memory calls gave the run beyond the memories it started with. */
export function recalledByToolOf(run: Pick<AgentRun, 'workingMemory'>): string[] {
  const texts = run.workingMemory?.recalledByTool;
  return Array.isArray(texts) ? texts.filter((t: unknown): t is string => typeof t === 'string' && t.trim().length > 0) : [];
}

/**
 * The note recall_memory gives the model when it found nothing the run was
 * not given already. It is for the model only: the answer is structured
 * (alreadyRecalled) so the run view says "No new memories found (4 already
 * in context)" and never shows this sentence.
 */
export const ALREADY_RECALLED =
  'No other memories: the relevant ones are already in your context (Relevant Memories). There is no need to search memory again for them.';

/** recall_memory's answer when every memory it found was given to the run already. */
export function alreadyRecalled(count: number): { memories: string[]; alreadyInContext: number; note: string } {
  return { memories: [], alreadyInContext: count, note: ALREADY_RECALLED };
}

/** The line under a "Relevant Memories" heading: these were looked up already. */
export const RECALL_NOTE = 'Looked up in memory for this request already; call recall_memory only for something these do not cover.';

/** `text` without a "Relevant Memories" block (recallBlock): what the run was given, not what it learned. */
export function withoutRecall(text: string): string {
  const kept: string[] = [];
  let inBlock = false;
  for (const line of text.split('\n')) {
    if (line.trim() === '## Relevant Memories') {
      inBlock = true;
      continue;
    }
    if (inBlock && (line.startsWith('- ') || line.trim() === RECALL_NOTE)) continue;
    inBlock = false;
    kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Whether a saved memory says what the agent's answer reported, listed or
 * told someone ("Reported in the answer to ...", "Listed W123 in today's
 * digest", "Already sent the user ..."). Such a memory is true only of an
 * answer that was delivered and stood: commitPending drops it otherwise.
 * Wide on purpose: a preference caught by it is only held until the
 * answer is out, while an answer fact it misses would outlive a failed run.
 */
export function describesAnswer(content: string): boolean {
  return /\b(report(?:ed|s|ing)?|answer(?:ed|s)?|repl(?:y|ied|ies)|respon(?:se|ded|ses)|listed|included|presented|told|sent|shared|mentioned|summari[sz]ed|delivered|digest|surfaced|notified|posted|already (?:covered|seen|given))\b/i.test(
    content,
  );
}

/** The most already-reported items a run's prompt lists. */
export const ALREADY_REPORTED_MAX = 100;

/**
 * The "already reported" section of a run's prompt: each item the agent's
 * earlier answers listed (earlierReportedItems, the very list the answer
 * check holds it to), newest first, by id, title and DOI, as the tool
 * results show them. In rc9 a bare list of ids under "Relevant memories",
 * after five prose facts, covered only runs made after #1174, and the
 * model re-listed 7 of its items (run fc270572). '' when there are none.
 */
export function alreadyReportedBlock(items: EarlierItem[]): string {
  if (!items.length) return '';
  const lines = items.slice(0, ALREADY_REPORTED_MAX).map((it) => {
    const id = it.ids[0]?.toUpperCase() ?? it.numbers[0] ?? '';
    const doi = it.dois[0] ? `DOI ${it.dois[0]}` : '';
    const title = it.title ? `"${it.title.length > 100 ? `${it.title.slice(0, 99)}…` : it.title}"` : '';
    return `- ${[id, title, doi].filter(Boolean).join(' — ')}`;
  });
  return (
    `[ALREADY REPORTED — DO NOT LIST AGAIN]\n` +
    `Your earlier answers already reported these ${items.length > lines.length ? `${lines.length} (of ${items.length})` : lines.length} items. ` +
    `Your instructions say to leave out what you already reported: when your tools return any of them again, do not list it, ` +
    `and count it as skipped. Match by id, DOI or title.\n${lines.join('\n')}`
  );
}

/** The most of one recalled memory put in front of the model. */
export const RECALL_ITEM_MAX_CHARS = 2000;

/** What kind of memory a recalled item is, as the model reads it: a document, or a fact's tier. */
export function recallLabel(item: Pick<MemoryItem, 'mode' | 'tier'>): string {
  return item.mode === 'document' ? 'document' : item.tier ?? 'memory';
}

/** A recalled item's text, cut at RECALL_ITEM_MAX_CHARS: a document copied in whole from another store is one long row. */
export function recallText(item: Pick<MemoryItem, 'content'>): string {
  const text = item.content ?? '';
  return text.length > RECALL_ITEM_MAX_CHARS ? `${text.slice(0, RECALL_ITEM_MAX_CHARS)}…` : text;
}

/** The "Relevant Memories" block a prompt carries, or '' when nothing was found. */
export function recallBlock(ranked: Array<Pick<RankedItem, 'item'>>): string {
  if (ranked.length === 0) return '';
  return `\n\n## Relevant Memories\n${RECALL_NOTE}\n` + ranked.map((r) => `- [${recallLabel(r.item)}] ${recallText(r.item)}`).join('\n');
}

/**
 * A finished run's own save, decided and paid for before the run is
 * reported complete (AgentMemoryKeeper.prepareSave), written after.
 */
export interface PreparedSave {
  scope: ScopeRef;
  /** What will be written: the facts, or the screened exchange. */
  entries: string[];
  /** The never-save rules left nothing of the exchange. */
  dropped: boolean;
  /**
   * Facts of the exchange it already remembered (recalled, or saved by the
   * model), not written: picked and filtered out, or left out by the facts
   * call as known (restatedKnown).
   */
  duplicates?: number;
  /** Why nothing is saved for this run (its check failed, a tool failed). */
  skipped?: string;
  /** What the model call cost the run; its tokens are on run.totalTokens already. */
  cost: number;
  /** The same per currency (common/money.ts). */
  costs?: Costs;
  duration: number;
}

/** How much of a recalled memory's text its run step keeps: enough to tell which one it was. */
export const RECALLED_PREVIEW_CHARS = 160;

/**
 * One recalled memory as the `memory_recall` step records it: its id, what
 * kind it is, the start of its text, when it was saved and by which run.
 * The run view lists them, so a later run's use of a memory can be traced
 * to the run that wrote it.
 */
export function recalledMemoryOf(item: Pick<MemoryItem, 'id' | 'mode' | 'tier' | 'content' | 'created_at' | 'provenance'>): {
  id: string;
  kind: string;
  text: string;
  savedAt?: string;
  savedByRun?: string;
} {
  const created = item.created_at ? new Date(item.created_at) : null;
  const savedByRun = item.provenance?.session_id ?? undefined;
  return {
    id: item.id,
    kind: recallLabel(item),
    text: savedPreview(item.content ?? ''),
    ...(created && !isNaN(created.getTime()) ? { savedAt: created.toISOString() } : {}),
    ...(savedByRun ? { savedByRun } : {}),
  };
}

/** A memory's text as a run step keeps it: one line, cut at RECALLED_PREVIEW_CHARS. */
export function savedPreview(content: string): string {
  const text = content.replace(/\s+/g, ' ').trim();
  return text.length > RECALLED_PREVIEW_CHARS ? `${text.slice(0, RECALLED_PREVIEW_CHARS - 1)}…` : text;
}

/**
 * What a run's memory lookup searches with: what the person asked. A run
 * started with `{ message }` is searched with the message, not its JSON;
 * an always-on run with the owner's words only (personWordsOf). '' when
 * the run carries none.
 */
export function recallQueryOf(run: Pick<AgentRun, 'input' | 'metadata'>): string {
  return personWordsOf(run);
}

/**
 * An autonomous agent's memory, as its Memory section says: whose memory a
 * run reads and writes (memoryScopeFor), the account it lives in, what is
 * saved after a run (facts, the conversation, or nothing unless asked),
 * the never-save rules every save is screened against, and how long a
 * saved memory is kept.
 *
 * Constructed per step next to the strategy runner, whose `callModel`
 * makes the screening and facts calls on the agent's main role, so they
 * are charged to the run and to that role like any other call.
 */
export class AgentMemoryKeeper {
  constructor(
    private readonly s: AgentRuntimeService,
    private readonly runner: AutonomousStrategyRunner,
  ) {}

  settings(agent: Pick<Agent, 'memoryConfig'>): MemorySettings {
    return memorySettings(agent.memoryConfig as AgentMemoryConfig);
  }

  /** The "Relevant memories" block for this step's prompt, or '' . */
  async recallContext(agent: Agent, run: AgentRun, query: string): Promise<string> {
    const scope = memoryScopeFor(agent, run);
    if (!scope || !query.trim()) return '';
    try {
      const ranked = await this.search(agent, run, scope, query, 5);
      return recallBlock(ranked);
    } catch (err: any) {
      this.s.logger.warn(`Failed to recall memories for run ${run.id}: ${err?.message ?? err}`);
      return '';
    }
  }

  /**
   * The memories a run starts with, when memory is on: looked up once, at
   * the start of the run, with what the person asked (recallQueryOf; the
   * conversation's last message when the run carries no words of its own),
   * and kept on the run so every later step reads the same block. Asked on
   * every step instead, the newest user message was a verifier's feedback
   * by the second answer. Recorded as a `memory_recall` step, so the run
   * shows it looked and how many memories it found. A lookup that fails is
   * recorded too, and the run goes on without memories.
   */
  async recallAtStart(agent: Agent, run: AgentRun, conversationQuery: () => Promise<string>): Promise<string> {
    const held = run.workingMemory?.memoryRecall;
    if (held && typeof held.context === 'string') return held.context;
    const s = this.settings(agent);
    if (!s.enabled) return '';
    const scope = memoryScopeFor(agent, run);
    if (!scope) return '';
    const startedAt = Date.now();
    let query = recallQueryOf(run);
    let ranked: RankedItem[] = [];
    let error: string | undefined;
    try {
      if (!query) query = (await conversationQuery()).trim();
      if (query) ranked = await this.search(agent, run, scope, query, 5);
    } catch (err: any) {
      error = `Failed to recall memories: ${err?.message ?? err}`;
      this.s.logger.warn(`${error} (run ${run.id})`);
    }
    const context = recallBlock(ranked);
    // The recalled texts are kept too: what the run was given is not saved
    // again as something it learned (recalledMemoriesOf).
    run.workingMemory = {
      ...(run.workingMemory ?? {}),
      memoryRecall: { context, found: ranked.length, texts: ranked.map((r) => r.item.content ?? '').filter(Boolean) },
    };
    run.steps.push({
      type: 'memory_recall',
      input: { scope: scope.scope_type, account: s.account },
      output: {
        found: ranked.length,
        // Which saved memories the run read, and which run saved each:
        // recall provenance, shown on the step.
        ...(ranked.length ? { memories: ranked.map((r) => recalledMemoryOf(r.item)) } : {}),
        ...(query ? {} : { skipped: 'nothing to search with' }),
      },
      duration: Date.now() - startedAt,
      timestamp: new Date().toISOString(),
      ...(error ? { error } : {}),
    });
    return context;
  }

  /**
   * The recall_memory tool. The run already carries the memories its start
   * found (recallAtStart), and a model asked to recall again tended to,
   * two to four times in one run, getting the same memories back. So only
   * memories this run has not been given yet are returned, as plain lines;
   * when there are none it is told they are in its context already.
   */
  async recall(agent: Agent, run: AgentRun, params: Record<string, any>): Promise<{ result?: any; error?: string }> {
    const scope = memoryScopeFor(agent, run);
    if (!scope) return { result: null, error: 'There is no memory to search on this run' };
    try {
      const ranked = await this.search(agent, run, scope, String(params.query ?? ''), Number(params.limit) || 5);
      if (ranked.length === 0) return { result: 'No relevant memories found.' };
      const given = recalledMemoriesOf(run);
      const fresh = ranked.map((r) => recallText(r.item)).filter((t) => t && !given.some((g) => sameMemory(g, t)));
      if (fresh.length === 0) return { result: alreadyRecalled(ranked.length) };
      run.workingMemory = { ...(run.workingMemory ?? {}), recalledByTool: [...recalledByToolOf(run), ...fresh] };
      return { result: fresh.map((t) => `- ${t}`).join('\n') };
    } catch (err: any) {
      return { result: null, error: `Failed to recall memory: ${err?.message ?? err}` };
    }
  }

  /**
   * The store_memory tool: screened against the never-save rules now, and
   * held on the run (`workingMemory.pendingMemories`) until it ends. A run
   * is not over when the model calls the tool: in a staging research digest
   * run (2026-11-13), the model saved "Reported in the answer ..." for nine
   * works and then hit its cost cap with no answer, and the next run
   * skipped all nine as already reported. So nothing the model saves is
   * written before the run completes (commitPending); a run that fails
   * leaves none of it behind.
   */
  async store(agent: Agent, run: AgentRun, team: Team, params: Record<string, any>): Promise<{ result?: any; error?: string }> {
    const scope = memoryScopeFor(agent, run);
    if (!scope) return { result: null, error: 'There is no memory to save to on this run' };
    // A visitor's run does not write memory unless the product opted its
    // visitors in -- the rule every save follows.
    if (!runMayWriteSharedMemory(run)) return { result: null, error: 'memory is not kept for visitor conversations' };
    const content = String(params.content ?? '').trim();
    if (!content) return { result: null, error: 'Nothing to save' };
    const s = this.settings(agent);
    const kept = await this.screen(run, team.main, content, s.neverSave);
    if (kept === null) return { result: 'Not saved: the agent is told never to save that.' };
    // A memory this run was given by recall is kept already.
    if (recalledMemoriesOf(run).some((m) => sameMemory(m, kept))) {
      return { result: 'Already in memory: it is not saved again.' };
    }
    const pending = pendingMemoriesOf(run);
    // The same thing saved twice in one run is one memory.
    if (!pending.some((p) => sameMemory(p.content, kept))) {
      const kind = memoryKindOf(params.type);
      pending.push({ content: kept, tags: Array.isArray(params.tags) ? params.tags.map(String) : [], ...(kind ? { kind } : {}) });
      run.workingMemory = { ...(run.workingMemory ?? {}), pendingMemories: pending };
    }
    return { result: 'Saved. It is kept once this run finishes with its answer; there is no need to save it again.' };
  }

  /**
   * The forget_memory tool: deletes what the agent saved that matches the
   * request, in the memory its run reads and writes. Before it, a person
   * who asked an agent to forget a rule was told it was "withdrawn" and
   * the memory stayed, answering every later run (Second Look 2, run
   * 0e482238). Only memories this agent may answer for go: in a person's
   * memory its own and the ones the person added (never another agent's);
   * in the shared organization memory only its own; in its own memory any.
   * A save held on this run that matches is dropped too.
   */
  async forget(agent: Agent, run: AgentRun, params: Record<string, any>): Promise<{ result?: any; error?: string }> {
    const scope = memoryScopeFor(agent, run);
    if (!scope) return { result: null, error: 'There is no memory on this run to forget from' };
    if (!runMayWriteSharedMemory(run)) return { result: null, error: 'memory is not kept for visitor conversations' };
    const query = String(params.query ?? '').trim();
    if (!query) return { result: null, error: 'Say what to forget' };
    const limit = Math.min(Math.max(Math.floor(Number(params.limit)) || 1, 1), FORGET_MAX);

    // A save made earlier in this run is not written yet: drop it here.
    const pending = pendingMemoriesOf(run);
    const terms = query.toLowerCase();
    const keptPending = pending.filter((p) => !p.content.toLowerCase().includes(terms) && !sameMemory(p.content, query));
    const droppedPending = pending.length - keptPending.length;
    if (droppedPending) run.workingMemory = { ...(run.workingMemory ?? {}), pendingMemories: keptPending };

    const s = this.settings(agent);
    if (s.account !== NATIVE_MEMORY_ACCOUNT) {
      return {
        result:
          `${droppedPending ? `Dropped ${droppedPending} not yet saved. ` : ''}` +
          `This agent keeps its memories in the outside memory account "${s.account}"; a memory there is removed on the Memory page or in that service, not by the agent.`,
      };
    }
    try {
      const ranked = await this.s.memoryService.search({ scope, query, mode: 'memory' as const, top_k: 10 });
      const mayForget = (item: MemoryItem): boolean => {
        const savedBy = item.provenance?.agent_id ?? null;
        if (scope.scope_type === 'agent') return true;
        if (scope.scope_type === 'user') return visibleToAgent(item, agent.id);
        return savedBy === agent.id;
      };
      const targets = ranked.map((r) => r.item).filter(mayForget).slice(0, limit);
      const forgotten: string[] = [];
      for (const item of targets) {
        if (await this.s.memoryService.deleteInScope(item.id, scope, { user_id: run.userId ?? undefined })) {
          forgotten.push(recallText(item));
        }
      }
      if (!forgotten.length && !droppedPending) return { result: 'Nothing in memory matches that, so nothing was forgotten.' };
      // Recalled earlier in this run: no longer something it remembers.
      if (forgotten.length) {
        run.workingMemory = {
          ...(run.workingMemory ?? {}),
          recalledByTool: recalledByToolOf(run).filter((t) => !forgotten.some((f) => sameMemory(f, t))),
        };
      }
      const lines = forgotten.map((t) => `- ${t}`).join('\n');
      return {
        result:
          `${forgotten.length ? `Deleted from memory:\n${lines}` : ''}` +
          `${droppedPending ? `${forgotten.length ? '\n' : ''}Dropped ${droppedPending} saved earlier in this run.` : ''}`,
      };
    } catch (err: any) {
      return { result: null, error: `Failed to forget: ${err?.message ?? err}` };
    }
  }

  /**
   * Write what the model saved during the run (store), now that it has
   * completed. A save that describes the answer ("reported", "listed in
   * the answer", describesAnswer) is kept only when the answer was
   * delivered (not empty) and its check did not fail: otherwise it would
   * tell later runs something was reported that nobody was given, or that
   * the checks refuted. Other saves (a preference the person stated) are
   * kept. Recorded as a `memory_save` step, which it hands back (null when
   * it recorded none). Never throws.
   */
  async commitPending(agent: Agent, run: AgentRun, team: Team): Promise<AgentRun['steps'][number] | null> {
    const pending = pendingMemoriesOf(run);
    if (!pending.length) return null;
    run.workingMemory = { ...(run.workingMemory ?? {}), pendingMemories: [] };
    const scope = memoryScopeFor(agent, run);
    if (!scope || !runMayWriteSharedMemory(run)) return null;
    const s = this.settings(agent);
    const answerStands = asText(run.output).trim().length > 0 && !verificationFailed(run);
    let saved = 0;
    let duplicates = 0;
    let dropped = 0;
    const savedIds: string[] = [];
    const savedTexts: string[] = [];
    for (const p of pending) {
      if (!answerStands && describesAnswer(p.content)) {
        dropped++;
        continue;
      }
      try {
        const put = await this.put(agent, run, scope, s, p.content, legacyTypeToTier(p.kind), p.tags ?? [], 'store_memory', p.kind);
        if (put?.duplicate) {
          duplicates++;
          continue;
        }
        if (put?.id) savedIds.push(put.id);
        savedTexts.push(savedPreview(p.content));
        saved++;
      } catch (err: any) {
        this.s.logger.warn(`Failed to save memory for run ${run.id}: ${err?.message ?? err}`);
      }
    }
    const step: AgentRun['steps'][number] = {
      type: 'memory_save',
      role: stampOf(team.main),
      input: { save: 'store_memory', scope: scope.scope_type, account: s.account },
      output: {
        saved,
        // Which memories this run wrote, so a later run's recall can be traced back to it.
        ...(savedIds.length ? { memoryIds: savedIds } : {}),
        // What they say, so the run view can list them.
        ...(savedTexts.length ? { texts: savedTexts } : {}),
        ...(duplicates ? { duplicates } : {}),
        ...(dropped ? { dropped: `${dropped} about the answer: ${asText(run.output).trim() ? 'its check failed' : 'no answer was given'}` } : {}),
      },
      cost: 0,
      duration: 0,
      timestamp: new Date().toISOString(),
    };
    run.steps.push(step);
    return step;
  }

  /**
   * What a finished run's own save will write, decided before the run
   * completes: the facts the main model picked from the exchange, or the
   * exchange as screened by the never-save rules. The model call is made
   * here, so its tokens and cost are on the run's totals before the run is
   * reported complete: a run's reported usage is what is persisted and
   * billed. Nothing is written yet; afterRun writes it once the completion
   * is committed. Null when the agent saves nothing on its own for this run.
   * Never throws.
   */
  async prepareSave(agent: Agent, run: AgentRun, team: Team): Promise<PreparedSave | null> {
    const s = this.settings(agent);
    if (!s.enabled || s.save === 'asked') return null;
    // An explorer's own run works for its parent; the parent saves.
    if (run.metadata?.actAs) return null;
    const scope = memoryScopeFor(agent, run);
    if (!scope || !runMayWriteSharedMemory(run)) return null;
    // Only what a person wrote is theirs. An always-on run's input is the
    // wake prompt the system wrote ("You are always on, and something woke
    // you..."); read as the person's words it became facts about them.
    const input = personWordsOf(run);
    // Nothing a person said: nothing to learn about them.
    if (!input) return null;
    // An answer the verification panel rejected (it ran out of revisions
    // with the checks still failing) is not saved: facts drawn from it carry
    // the very conclusion the checks refuted, and a later run would recall
    // it as true. Nor is a run whose tool never answered: what it leaves is
    // the outage, not a fact (failedTools).
    const broken = failedTools(run);
    const skipped = verificationFailed(run)
      ? 'the answer did not pass verification'
      : broken.length
        ? `a tool call failed: ${broken.join(', ')}`
        : null;
    if (skipped) return { scope, entries: [], dropped: false, skipped, cost: 0, duration: 0 };
    const output = asText(run.output).trim();
    // A recalled-memories block is what the run was given, never what it learned.
    const exchange = `Person: ${withoutRecall(input)}\nAgent: ${withoutRecall(output)}`;
    const startedAt = Date.now();
    const costBefore = run.totalCost || 0;
    const costsBefore = costsOf(run);

    let entries: string[] = [];
    let dropped = false;
    let duplicates = 0;
    // What the answer reported is not a fact to rank by similarity: every
    // later run is given it from the agent's earlier answers
    // (alreadyReportedBlock, the list the answer check holds it to).
    if (s.save === 'facts') {
      // What the run was given from memory, and what the model saved on it,
      // are already kept: they are not new facts (run 56b8fdec saved the 4
      // memories it recalled again).
      const known = [...recalledMemoriesOf(run), ...pendingMemoriesOf(run).map((m) => m.content)];
      const answer = await this.runner.callModel(run, team.main, request(factsPrompt(s.neverSave, known), exchange));
      const picked = answer.error ? [] : parseFacts(answer.content);
      entries = newMemories(picked, known);
      // Already known: a fact it picked anyway that repeats one kept (or
      // another it picked), plus each remembered item it says the exchange
      // stated again and so left out. Told not to return what is kept, it
      // returned none on run 0e7e01c7 and the step said 0 while the answer
      // restated both recalled facts. One counted by both ways counts once.
      const matched = new Set(known.flatMap((k, i) => (picked.some((p) => sameMemory(k, p)) ? [i] : [])));
      const restated = answer.error ? [] : restatedKnown(answer.content, known).filter((i) => !matched.has(i));
      duplicates = picked.length - entries.length + restated.length;
    } else {
      const kept = await this.screen(run, team.main, exchange, s.neverSave);
      if (kept === null) dropped = true;
      else entries = [kept];
    }
    return {
      scope,
      entries,
      dropped,
      ...(duplicates ? { duplicates } : {}),
      cost: (run.totalCost || 0) - costBefore,
      costs: subtractCosts(costsOf(run), costsBefore),
      duration: Date.now() - startedAt,
    };
  }

  /**
   * What a finished run leaves in memory: what the model saved during it
   * (commitPending), then its facts, or the exchange as said, per the
   * agent's "what gets saved" (prepareSave, made before the completion was
   * committed; made here when the caller did not). Recorded as
   * `memory_save` steps. Never throws; a save that fails is logged.
   */
  async afterRun(agent: Agent, run: AgentRun, team: Team, prepared?: PreparedSave | null): Promise<void> {
    const savedByModel = pendingMemoriesOf(run).map((m) => m.content);
    const committed = await this.commitPending(agent, run, team);
    const p = prepared === undefined ? await this.prepareSave(agent, run, team) : prepared;
    if (!p) return;
    const s = this.settings(agent);
    if (p.skipped) {
      run.steps.push({
        type: 'memory_save',
        role: stampOf(team.main),
        input: { save: s.save, scope: p.scope.scope_type, account: s.account },
        output: { saved: 0, skipped: p.skipped },
        cost: 0,
        duration: 0,
        timestamp: new Date().toISOString(),
      });
      return;
    }
    const startedAt = Date.now();
    let saved = 0;
    const savedIds: string[] = [];
    const savedTexts: string[] = [];
    // What the model saved on this run is kept once: its facts do not add
    // the same thing again (run 86b669e3 kept each fact twice).
    const entries = newMemories(p.entries, savedByModel);
    let duplicates = (p.duplicates ?? 0) + p.entries.length - entries.length;
    for (const content of entries) {
      try {
        const put = await this.put(
          agent,
          run,
          p.scope,
          s,
          content,
          s.save === 'facts' ? 'long' : 'project',
          ['auto-saved', s.save === 'facts' ? 'fact' : 'conversation'],
          s.save === 'facts' ? 'auto_save_facts' : 'auto_save_conversation',
          s.save === 'facts' ? 'fact' : 'episode',
        );
        if (put?.duplicate) {
          duplicates++;
          continue;
        }
        if (put?.id) savedIds.push(put.id);
        savedTexts.push(savedPreview(content));
        saved++;
      } catch (err: any) {
        this.s.logger.warn(`Failed to save memory for run ${run.id}: ${err?.message ?? err}`);
      }
    }
    const duration = p.duration + (Date.now() - startedAt);
    // The model saved during the run and its facts add nothing new: one
    // save step, not "Saved 1 new memory" followed by "Nothing new to save
    // (1 already known)". The facts call's cost and time go on that step.
    if (committed && saved === 0 && !p.dropped) {
      committed.cost = (committed.cost ?? 0) + p.cost;
      committed.costs = addCosts(committed.costs, p.costs);
      committed.duration = (committed.duration ?? 0) + duration;
      return;
    }
    run.steps.push({
      type: 'memory_save',
      role: stampOf(team.main),
      input: { save: s.save, scope: p.scope.scope_type, account: s.account },
      output: {
        saved,
        ...(savedIds.length ? { memoryIds: savedIds } : {}),
        ...(savedTexts.length ? { texts: savedTexts } : {}),
        ...(duplicates ? { duplicates } : {}),
        ...(p.dropped ? { dropped: 'never-save rules' } : {}),
      },
      cost: p.cost,
      costs: p.costs ?? {},
      duration,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * `text` with whatever the never-save rules cover taken out, by the
   * agent's main model; null when nothing may be kept, or when the check
   * could not be made (a save that was not checked is not made).
   */
  private async screen(run: AgentRun, main: ModelRoleCall, text: string, rules: string[]): Promise<string | null> {
    if (rules.length === 0) return text;
    const answer = await this.runner.callModel(run, main, request(screenPrompt(rules), text));
    if (answer.error) return null;
    const kept = answer.content.trim();
    if (!kept || kept.toUpperCase() === NOTHING) return null;
    return kept;
  }

  /** The agent's own account, when it has one, used as the run's principal. */
  private accountUse(agent: Agent, run: AgentRun, s: MemorySettings): AgentAccountUse {
    return s.credentialId ? { credentialId: s.credentialId, agentId: agent.id, principal: principalOfRun(run) } : {};
  }

  /**
   * Facts and documents alike, in the run's scope. A document someone
   * added on the Memory page lives in almyty's own store (outside memory
   * services keep facts only), so an agent whose memories go to an
   * outside account looks there for facts and here for documents.
   *
   * In a person's memory, which every per-person agent of theirs shares,
   * another agent's memories are left out (memory-recall-scope.ts); more
   * are looked up so that dropping those still leaves `topK`.
   */
  private async search(agent: Agent, run: AgentRun, scope: ScopeRef, query: string, topK: number): Promise<RankedItem[]> {
    const person = scope.scope_type === 'user';
    const found = await this.searchScope(agent, run, scope, query, person ? topK * 3 : topK);
    return recallForAgent(found, { scopeType: scope.scope_type, agentId: agent.id, query }).slice(0, topK);
  }

  private async searchScope(agent: Agent, run: AgentRun, scope: ScopeRef, query: string, topK: number): Promise<RankedItem[]> {
    const s = this.settings(agent);
    if (s.account === NATIVE_MEMORY_ACCOUNT) {
      const q = { scope, query, top_k: topK };
      if (this.s.memoryAccounts) return this.s.memoryAccounts.search(run.organizationId, s.account, q, this.accountUse(agent, run, s));
      return this.s.memoryService.search(q);
    }
    if (!this.s.memoryAccounts) throw new Error(`The memory account \"${s.account}\" is not reachable here`);
    const facts = await this.s.memoryAccounts.search(
      run.organizationId,
      s.account,
      { scope, query, mode: 'memory' as const, top_k: topK },
      this.accountUse(agent, run, s),
    );
    let documents: RankedItem[] = [];
    try {
      documents = await this.s.memoryService.search({ scope, query, mode: 'document' as const, top_k: topK });
    } catch (err: any) {
      this.s.logger.warn(`Failed to search documents for run ${run.id}: ${err?.message ?? err}`);
    }
    // Scores from two stores do not compare; take them in turn, best first.
    const merged: RankedItem[] = [];
    for (let i = 0; merged.length < topK && (i < facts.length || i < documents.length); i++) {
      if (i < facts.length) merged.push(facts[i]);
      if (i < documents.length && merged.length < topK) merged.push(documents[i]);
    }
    return merged;
  }

  /**
   * A memory in the scope that says what `content` says (sameMemory), or
   * null. A lookup that fails does not cost the save: it is logged and the
   * memory written.
   */
  private async findSame(agent: Agent, run: AgentRun, scope: ScopeRef, s: MemorySettings, content: string): Promise<MemoryItem | null> {
    try {
      if (typeof this.s.memoryAccounts?.findSame === 'function') {
        return await this.s.memoryAccounts.findSame(run.organizationId, s.account, scope, content, this.accountUse(agent, run, s));
      }
      if (s.account === NATIVE_MEMORY_ACCOUNT && typeof this.s.memoryService?.findSameMemory === 'function') {
        return await this.s.memoryService.findSameMemory(scope, content);
      }
    } catch (err: any) {
      this.s.logger.warn(`Failed to look for the same memory for run ${run.id}: ${err?.message ?? err}`);
    }
    return null;
  }

  private async put(
    agent: Agent,
    run: AgentRun,
    scope: ScopeRef,
    s: MemorySettings,
    content: string,
    tier: Tier,
    tags: string[],
    via: string,
    kind?: MemoryKind,
  ): Promise<{ id: string; duplicate?: boolean }> {
    // A memory the scope already holds is not written again, whichever way
    // the run came by it: the model's save, the run's facts, or a recalled
    // memory said again (staging runs 86b669e3, 56b8fdec).
    const same = await this.findSame(agent, run, scope, s, content);
    if (same) return { id: same.id, duplicate: true };
    const provenance: Provenance = {
      agent_id: agent.id,
      session_id: run.id,
      collab_id: null,
      model: null,
      provider: null,
      tool_chain: [via],
      created_by: 'agent',
      source_backend: s.account,
    };
    const input: PutInput = {
      mode: 'memory',
      scope,
      content,
      tier,
      tags,
      // What kind of memory it is (fact, preference, ...): the tier keeps how
      // long it lasts, this keeps what it is, for the agent's Memory tab.
      metadata: { source: { type: 'agent_runtime', id: run.id, name: agent.name }, ...(kind ? { type: kind } : {}) },
      provenance,
    };
    const actor = { user_id: run.userId ?? undefined };
    const ttl = retentionSeconds(s);
    if (this.s.memoryAccounts) {
      return this.s.memoryAccounts.put(run.organizationId, s.account, input, actor, {
        agentId: agent.id,
        runId: run.id,
        expiresInSeconds: ttl,
        ...this.accountUse(agent, run, s),
      });
    }
    if (s.account !== NATIVE_MEMORY_ACCOUNT) throw new Error(`The memory account "${s.account}" is not reachable here`);
    return this.s.memoryService.put({ ...input, ttl_seconds: ttl }, actor);
  }
}

function request(system: string, user: string): ChatRequest {
  return {
    messages: [
      { role: 'system' as any, content: system },
      { role: 'user' as any, content: user },
    ],
    skipToolExecution: true,
  };
}
