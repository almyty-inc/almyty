import { replyText } from '../llm-providers/reply-text';
import { AgentRun, AgentRunStatus } from '../../entities/agent-run.entity';
import { PARENT_ENDED_ERROR, childTag } from './child-runs';
import { childClientTools } from './client-tools';
import type { ChatRequest, ChatResponse } from '../llm-providers/llm-providers.service';
import { principalOfRun } from '../../common/authorization/execution-access.service';
import type { AgentRuntimeService } from './agent-runtime.service';
import type { AgentVerifierHelper, CheckerConfig, VerifyPanelResult } from './agent-verifier.helper';
import type { WholeToolResult } from './answer-checks';
import { answerCallMessages } from './final-answer';
import { checkRunLimits, costCapOf, type ResolvedRunLimits } from './run-limits';
import { Costs, Spent, addCosts, addSpend, costsOf, normaliseCurrency, spentCosts, usdOf } from '../../common/money';
import { remainingCap } from '../../common/cost-caps';
import { EXTRACT_CONTEXT_INSTRUCTION, ExtractedContext, parseExtractedContext } from './strategies/extract-context';
import {
  applyRecall,
  bestOfNJudgePrompt,
  confirmFindings,
  consensusJudgePrompt,
  creditsToConfirm,
  markExclusive,
  parseBestOfNPick,
  parseConsensus,
  responseLabels,
  type JudgedFinding,
} from './strategies/judging';
import { checkMemo, entailmentPrompt, parseEntailment, parseRecall, recallPrompt, type MemoNote } from './strategies/attribution';
import { AgentRoleCall, ModelRoleCall, RoleStamp, TeamRole, stampOf } from './autonomous-team';
import { EXPLORER_TOOL_CALLS_DEFAULT } from './autonomous-models';

/**
 * The model work an autonomous strategy does beyond the loop's own call:
 * checking a draft, extra candidate answers and the judge that picks one,
 * panel answers and their consensus, explorers and the brief, teammates.
 *
 * Constructed per step by AgentStepProcessor with the runtime and the
 * shared verifier, so it adds nothing to the dependency graph and a run
 * on the Single strategy never touches it. Every call here is charged to
 * the run (totalCost, totalTokens) and to the role that made it
 * (metadata.roleCosts), and every call that is a step of the run is
 * recorded on `run.steps` with that role.
 *
 * See docs/autonomous-models.md for what each strategy does.
 */

/** A role's spend on one run. */
export interface RoleCost {
  name: string;
  purpose: string;
  kind: 'model' | 'agent';
  /** USD, the entry of `costs` older readers show. */
  cost: number;
  /** The role's spend per currency (common/money.ts). */
  costs?: Costs;
  tokens: number;
  calls: number;
  /** The model(s) the line ran on, when its calls are recorded on no step of their own (context summaries). */
  model?: string;
}

/** One model call made for a role, and what it cost. */
export interface RoleAnswer {
  content: string;
  cost: number;
  costs?: Costs;
  inputTokens: number;
  outputTokens: number;
  duration: number;
  model?: string;
  providerId?: string;
  routing?: ChatResponse['routing'];
  error?: string;
}

/** A child run made for a role (an agent panelist or teammate, an explorer). */
export interface ChildRunResult {
  childRunId?: string;
  status: string;
  output: string;
  cost: number;
  costs?: Costs;
  tokens: number;
  /** Of `tokens`, what went in and what came out, from the child's own steps. */
  inputTokens?: number;
  outputTokens?: number;
  /** How many model calls the child made. */
  calls?: number;
  /** The models that answered them, in the order they first did. */
  models?: string[];
  duration: number;
  error?: string;
}

/**
 * What a child run's own steps say about its model calls: each call's step
 * records its tokens in and out and the model that answered. The child's
 * total alone read "0 in / 42,245 out" on its parent's step, "Calls 1" for
 * an explorer that asked its model four times, and left its model out of
 * the run's models.
 */
export function childRunUsage(row: Pick<AgentRun, 'steps'> | null | undefined): { inputTokens: number; outputTokens: number; calls: number; models: string[] } {
  let inputTokens = 0;
  let outputTokens = 0;
  let calls = 0;
  const models: string[] = [];
  for (const step of Array.isArray(row?.steps) ? row!.steps : []) {
    const tokens = (step as any)?.tokens;
    if (!tokens || typeof tokens !== 'object') continue;
    calls++;
    inputTokens += Number(tokens.input) || 0;
    outputTokens += Number(tokens.output) || 0;
    const model = (step as any)?.output?.routing?.vendorModelId || (step as any)?.output?.model;
    if (typeof model === 'string' && model && !models.includes(model)) models.push(model);
  }
  return { inputTokens, outputTokens, calls, models };
}

/** The models line of a step a child run stands behind. */
function childModels(child: Pick<ChildRunResult, 'models'>): { model?: string; models?: string[] } {
  return child.models?.length ? { model: child.models[0], models: child.models } : {};
}

/** Longest a strategy waits on one child run. */
const CHILD_RUN_TIMEOUT_MS = 300_000;
/** Step ceiling for a child run a strategy starts. */
const CHILD_RUN_MAX_STEPS = 20;
/** How often a child that is asleep or held elsewhere is looked at again. */
const CHILD_POLL_MS = 2_000;
/** The shortest wait between two looks at a child. */
const CHILD_MIN_WAIT_MS = 50;
/** Time past a child's own duration limit it is still waited for: its limit ends it, this is a backstop. */
const CHILD_WAKE_GRACE_MS = 5_000;
const CHILD_DONE: AgentRunStatus[] = [AgentRunStatus.COMPLETED, AgentRunStatus.FAILED, AgentRunStatus.CANCELLED, AgentRunStatus.TIMEOUT];

/**
 * What an explorer's run is asked (explore, extract, patch): the task, as
 * something to look into and report on, never to carry out. Its tools are
 * read-only as well (read-only-run.ts); the brief says why.
 */
export function explorerBrief(task: string, toolCallCap?: number): string {
  return [
    'Explore this task and report what you find. Do not carry it out.',
    'Change nothing: do not edit or create files, commit, push, open pull requests or issues, send messages, or call anything that writes. ' +
      'Your tools only read. Another model will make the change, working from your report.',
    'Report the specifics that matter: where things are (files, functions, records, URLs), how they work now, what would need to change and why, ' +
      'what you tried that did not work, and open questions.',
    ...(toolCallCap
      ? [`You have at most ${toolCallCap} tool call${toolCallCap === 1 ? '' : 's'}. After that your tools are taken away and you write the report from what you have.`]
      : []),
    '',
    'Task:',
    task.trim() || '(not given)',
  ].join('\n');
}

/** What a child that stopped for a person asked: its question, or the calls it held for an approval. */
export function whatChildAsked(child: Pick<AgentRun, 'steps'> | null | undefined): string | undefined {
  const steps = Array.isArray(child?.steps) ? child!.steps : [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const out = (steps[i] as any)?.output;
    if (!out || typeof out !== 'object') continue;
    if (typeof out.question === 'string' && out.question.trim()) return out.question.trim();
    if (Array.isArray(out.heldToolCalls) && out.heldToolCalls.length) {
      return `approval for ${out.heldToolCalls.map((h: any) => h?.tool).filter(Boolean).join(', ')}`;
    }
    if (typeof out.reason === 'string' && out.reason.trim() && (out.status === 'waiting_input' || out.status === 'waiting_approval')) return out.reason.trim();
  }
  return undefined;
}

const asText = (value: unknown): string =>
  typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

/**
 * Add a call's spend to the role's line on the run. Leaves totalCost
 * alone. `spent` is the call's spend (a response, a panel, a child run's
 * map) or, from older callers, a USD figure; the line keeps it per
 * currency in `costs`, with `cost` its USD entry (common/money.ts).
 */
export function chargeRole(run: AgentRun, role: TeamRole | RoleStamp, spent: number | Spent | Costs | null | undefined, tokens: number, calls = 1, model?: string): void {
  const metadata = (run.metadata = run.metadata ?? {});
  const costs: Record<string, RoleCost> = (metadata.roleCosts = metadata.roleCosts ?? {});
  const line = costs[role.key] ?? { name: role.name, purpose: role.purpose, kind: role.kind, cost: 0, tokens: 0, calls: 0 };
  const delta = typeof spent === 'number' ? spentCosts({ cost: spent }) : spentCosts(spent);
  line.costs = addCosts(line.costs ?? (line.cost ? { USD: line.cost } : {}), delta);
  line.cost = usdOf(line.costs);
  line.tokens += tokens || 0;
  line.calls += calls;
  if (model && !(line.model ?? '').split(', ').includes(model)) line.model = line.model ? `${line.model}, ${model}` : model;
  costs[role.key] = line;
}

/**
 * What a child run may spend: what is left of this run's cap in each
 * currency, and only in the currencies this run has a limit for, so a
 * child can never spend where its parent could not hold it
 * (common/cost-caps.ts). `share` divides it between that many children.
 */
export function childBudget(
  run: Pick<AgentRun, 'totalCost' | 'costs'>,
  limits: ResolvedRunLimits,
  share = 1,
): { maxCostCents: number; maxCostCentsByCurrency: Record<string, number>; costCurrencies: string[] } {
  const left = remainingCap(costCapOf(limits), costsOf(run));
  const currency = normaliseCurrency(limits.currency);
  const each = (cents: number) => Math.max(1, Math.floor(cents / Math.max(1, share)));
  const maxCostCentsByCurrency: Record<string, number> = {};
  for (const [code, cents] of Object.entries(left)) if (code !== currency) maxCostCentsByCurrency[code] = each(cents);
  return {
    maxCostCents: each(left[currency] ?? 0),
    maxCostCentsByCurrency,
    costCurrencies: Object.keys(left).sort(),
  };
}

/** Which model answered a call, for the step it is recorded on. */
export function answeredBy(
  response: Pick<ChatResponse, 'model' | 'routing'> | null | undefined,
  role: Pick<ModelRoleCall, 'model' | 'providerId'>,
): { model?: string; providerId?: string; routing?: ChatResponse['routing'] } {
  const model = response?.model || response?.routing?.vendorModelId || role.model;
  const providerId = response?.routing?.providerId ?? role.providerId;
  return {
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(response?.routing ? { routing: response.routing } : {}),
  };
}

/** Characters of a teammate's request and of its answer a step keeps (the run view shows them folded). */
export const TEAMMATE_TEXT_CHARS = 32 * 1024;

/** A request or answer as a step keeps it: whole up to TEAMMATE_TEXT_CHARS, then cut with a note of how much. */
export function keptText(text: string | null | undefined, max = TEAMMATE_TEXT_CHARS): string {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}\n… (${s.length - max} more characters not kept)` : s;
}

/** The name a person gave the teammate a tool call asks, for the step and the events (`ask_teammate_1` is the tool's id). */
export function teammateLabel(teammates: ReadonlyMap<string, Pick<TeamRole, 'name'>>, toolName: string): { label?: string } {
  const name = teammates.get(toolName)?.name?.trim();
  return name ? { label: name } : {};
}

/**
 * Which model gave a one-checker verdict, for the verify step it is
 * recorded on: a check is a step a role answered, and the step says which
 * model that was the same way a call does. A panel of several checkers
 * keeps the attribution per checker, in `checkers`.
 */
export function checkedBy(
  panel: Pick<VerifyPanelResult, 'checkers'>,
): { model?: string; providerId?: string; routing?: ChatResponse['routing'] } {
  if (panel.checkers.length !== 1) return {};
  const { model, providerId, routing } = panel.checkers[0];
  return {
    ...(model ? { model } : {}),
    ...(providerId ? { providerId } : {}),
    ...(routing ? { routing } : {}),
  };
}

/** What a check read and wrote, for the verify step it is recorded on: the run view shows the input tokens on each check. */
export function checkTokens(panel: Pick<VerifyPanelResult, 'inputTokens' | 'outputTokens'>): { input: number; output: number } {
  return { input: panel.inputTokens ?? 0, output: panel.outputTokens ?? 0 };
}

/**
 * The agent's own answer check (`agentConfig.verify`): its checkers are
 * not a strategy role, but what they cost is the run's, and "Cost by role"
 * left it out (run 92f17cec: $0.0453 of $0.0623). Its spend is a line of
 * its own.
 */
export const ANSWER_CHECK_ROLE: RoleStamp = { key: 'answer_check', name: 'Answer check', purpose: 'checker', kind: 'model' };
/**
 * What folding a long conversation into a summary costs (context compaction,
 * agent-context-compactor.helper.ts), a line of its own in "Cost by role".
 * It was added to the run's total and to no line, so the lines summed to half
 * the header on a standing thread that compacts every step (run bb646519:
 * $0.89 of $1.82).
 */
export const CONTEXT_SUMMARY_ROLE: RoleStamp = { key: 'context_summary', name: 'Context summaries', purpose: 'summariser', kind: 'model' };

/**
 * The recall pass of a panel's attribution (AutonomousStrategyRunner
 * recallCredits): the cheapest model the organization can route to whose
 * context holds the prompt (about three characters a token) and a reply,
 * within the judge's privacy tier and regions when the judge has them.
 * Its calls are a line of their own in "Cost by role".
 */
export function attributionCheckRole(judge: Pick<ModelRoleCall, 'routing'>, promptChars: number): ModelRoleCall {
  const { privacyTier, regions } = judge.routing ?? {};
  return {
    key: 'attribution_check',
    name: 'Attribution check',
    purpose: 'checker',
    kind: 'model',
    temperature: 0,
    maxTokens: 4096,
    routing: {
      objective: 'cheapest',
      minContextLength: Math.max(16_000, Math.ceil(promptChars / 3) + 4096),
      ...(privacyTier ? { privacyTier } : {}),
      ...(regions?.length ? { regions } : {}),
    },
  };
}

/** The request a model role makes: the base request on the role's model and sampling. */
export function requestFor(role: ModelRoleCall, base: ChatRequest): ChatRequest {
  const { routing: _routing, model: _model, temperature: _t, maxTokens: _m, ...rest } = base;
  return {
    ...rest,
    model: role.routing ? undefined : role.model,
    temperature: role.temperature,
    maxTokens: role.maxTokens,
    ...(role.routing ? { routing: role.routing } : {}),
  };
}

/** The checker a role is, in the verifier's terms. */
export function checkerOf(role: ModelRoleCall): CheckerConfig {
  return {
    name: role.name,
    ...(role.providerId ? { providerId: role.providerId } : {}),
    ...(role.routing ? { routing: role.routing } : { model: role.model }),
    ...(role.instructions ? { instructions: role.instructions } : {}),
    ...(role.temperature !== undefined ? { temperature: role.temperature } : {}),
    ...(role.maxTokens !== undefined ? { maxTokens: role.maxTokens } : {}),
  };
}

/** The last thing the user said in a conversation, as text. */
export function latestUserText(messages: ChatRequest['messages'], fallback: unknown): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as any;
    if (m?.role === 'user' && !m.toolCallId) {
      const text = asText(m.content).trim();
      if (text) return text;
    }
  }
  return asText(fallback);
}

/**
 * The messages with a role's extra instructions added as a system message
 * after the agent's own system prompt. The builder offers "Extra
 * instructions" on every panelist, and a model panelist used to answer
 * without them: three panelists with three angles gave the same reading.
 */
export function withRoleInstructions(
  messages: ChatRequest['messages'],
  role: Pick<ModelRoleCall, 'name' | 'instructions'>,
): ChatRequest['messages'] {
  const extra = role.instructions?.trim();
  if (!extra) return messages;
  let at = 0;
  while (at < messages.length && (messages[at] as any)?.role === 'system') at++;
  const note = { role: 'system', content: `[YOUR ROLE: ${role.name}]\n${extra}` } as any;
  return [...messages.slice(0, at), note, ...messages.slice(at)] as ChatRequest['messages'];
}

export class AutonomousStrategyRunner {
  constructor(
    private readonly s: AgentRuntimeService,
    private readonly verifier: AgentVerifierHelper,
    /** How a child run is waited on: the clock and the poll interval (tests set both). */
    private readonly waiting: { sleep?: (ms: number) => Promise<void>; pollMs?: number } = {},
  ) {}

  private get pollMs(): number {
    return this.waiting.pollMs ?? CHILD_POLL_MS;
  }

  private sleep(ms: number): Promise<void> {
    return this.waiting.sleep ? this.waiting.sleep(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * One call by a model role, charged to the run and the role. Never
   * throws: a failed call comes back with `error` and no content, so a
   * strategy can drop one candidate or one panelist without failing the
   * run over it.
   */
  async callModel(run: AgentRun, role: ModelRoleCall, request: ChatRequest): Promise<RoleAnswer> {
    const startedAt = Date.now();
    try {
      const response = await this.s.llmProvidersService.chatStream(
        role.providerId,
        // Every role -- worker, judge, checker, summariser -- is told today's date.
        { ...requestFor(role, request), currentTime: true },
        run.organizationId,
        principalOfRun(run),
        () => undefined,
      );
      const cost = response.cost || 0;
      const costs = spentCosts(response);
      const inputTokens = response.usage?.inputTokens || 0;
      const outputTokens = response.usage?.outputTokens || 0;
      const tokens = response.usage?.totalTokens || inputTokens + outputTokens;
      addSpend(run, costs);
      run.totalTokens += tokens;
      chargeRole(run, role, costs, tokens);
      return {
        content: replyText(response.message?.content),
        cost,
        costs,
        inputTokens,
        outputTokens,
        duration: Date.now() - startedAt,
        ...answeredBy(response, role),
      };
    } catch (err: any) {
      chargeRole(run, role, 0, 0);
      return {
        content: '',
        cost: 0,
        inputTokens: 0,
        outputTokens: 0,
        duration: Date.now() - startedAt,
        error: err?.message ?? String(err),
        ...answeredBy(null, role),
      };
    }
  }

  /**
   * A no-tools answer from a model role over the loop's conversation: the
   * same system prompt, memory and turns the loop's own call saw, with the
   * tool turns written out as text (final-answer.ts), and the role's own
   * extra instructions (a panelist's angle) after the system prompt.
   */
  answerOver(run: AgentRun, role: ModelRoleCall, loopRequest: ChatRequest): Promise<RoleAnswer> {
    return this.callModel(run, role, {
      ...loopRequest,
      messages: withRoleInstructions(answerCallMessages(loopRequest.messages as any[]) as ChatRequest['messages'], role),
      tools: undefined,
    });
  }

  /**
   * The checker role's refute-only verdict on `target`, through the
   * shared verifier. An error or unreadable verdict is a fail: "we could
   * not tell" must never pass an unchecked answer. `prepared` is what the
   * caller has for the check (AgentStepProcessor.prepareCheck): the
   * evidence, the agent's own rules, and the checker with its output budget.
   */
  async check(
    run: AgentRun,
    checker: ModelRoleCall,
    target: string,
    spec?: string,
    prepared?: { evidence?: string; rules?: string; checkers?: CheckerConfig[]; earlier?: string[]; toolResults?: WholeToolResult[] },
  ): Promise<VerifyPanelResult> {
    const sized = prepared?.checkers?.[0];
    const panel = await this.verifier.runPanel(
      {
        target,
        spec,
        checkers: [sized ?? checkerOf(checker)],
        policy: 'any_fail_blocks',
        ...(prepared?.evidence ? { evidence: prepared.evidence } : {}),
        ...(prepared?.rules ? { rules: prepared.rules } : {}),
        ...(prepared?.earlier ? { earlier: prepared.earlier } : {}),
        ...(prepared?.toolResults ? { toolResults: prepared.toolResults } : {}),
      },
      run.organizationId,
      principalOfRun(run),
    );
    addSpend(run, panel);
    run.totalTokens += panel.tokens;
    chargeRole(run, checker, panel, panel.tokens);
    return panel;
  }

  /**
   * Best of N: the loop's answer is candidate 1; the main role writes
   * N-1 more over the same context, and the checker picks one.
   *
   * An extra candidate is not started once the run is at a ceiling, and
   * one that fails or comes back empty is dropped rather than judged. With
   * one candidate left there is nothing to choose between, and no judging
   * call is paid for.
   */
  async bestOfN(opts: {
    run: AgentRun;
    main: ModelRoleCall;
    judge: ModelRoleCall;
    loopRequest: ChatRequest;
    first: string;
    n: number;
    limits: ResolvedRunLimits;
  }): Promise<{ content: string; picked: number; candidates: number }> {
    const { run, main, judge, loopRequest, first, n, limits } = opts;
    const candidates: string[] = [first];
    for (let i = 2; i <= n; i++) {
      if (checkRunLimits(run, limits)) {
        this.record(run, main, 'llm_call', { status: 'candidate', candidate: i, skipped: 'run limit reached' }, null);
        break;
      }
      const answer = await this.answerOver(run, main, loopRequest);
      this.record(run, main, 'llm_call', { status: 'candidate', candidate: i, content: keptText(answer.content) }, answer);
      if (answer.content.trim()) candidates.push(answer.content);
    }
    if (candidates.length < 2) {
      this.record(run, judge, 'judge', { strategy: 'best_of_n', picked: 1, candidates: candidates.length, skipped: 'one candidate' }, null);
      return { content: candidates[0], picked: 1, candidates: candidates.length };
    }
    const verdict = await this.callModel(run, judge, {
      messages: [
        ...(judge.instructions ? [{ role: 'system' as any, content: judge.instructions }] : []),
        { role: 'user' as any, content: bestOfNJudgePrompt(candidates) },
      ],
    });
    const { index, read } = parseBestOfNPick(verdict.content, candidates.length);
    this.record(
      run,
      judge,
      'judge',
      { strategy: 'best_of_n', picked: index + 1, candidates: candidates.length, ...(read ? {} : { unread: true }) },
      verdict,
    );
    return { content: candidates[index], picked: index + 1, candidates: candidates.length };
  }

  /**
   * Panel: the loop's answer (the main role's) and each panelist's, then
   * the judge writes one complete answer from them (consensusJudgePrompt:
   * the question, every answer whole, and its own instructions on how to
   * combine them). A model panelist answers over the same conversation
   * with no tools; an agent panelist answers as its own run of that agent,
   * on the user's latest message.
   *
   * Each answer is kept on its step whole, up to TEAMMATE_TEXT_CHARS
   * (keptText), the main role's on a step of its own: the main role's
   * call step ends up recording the judged answer. They were cut to 200
   * characters, so a panel's memos could not be read back from the run.
   *
   * The judge sees each answer under its role's name, so it can say who
   * raised what. The main role's step names the model that wrote its
   * answer (`firstModel`, the loop's call) and says where that call's cost
   * is counted (`costCountedIn: 'answer'`, the main role's answer step),
   * so it does not read as a free call.
   */
  async panel(opts: {
    run: AgentRun;
    main: ModelRoleCall;
    panelists: TeamRole[];
    judge: ModelRoleCall;
    loopRequest: ChatRequest;
    first: string;
    /** The model the loop's call answered on, which wrote `first`. */
    firstModel?: string;
    limits: ResolvedRunLimits;
  }): Promise<{ content: string; agreement?: number; consensusReached: boolean; answers: number }> {
    const { run, main, panelists, judge, loopRequest, first, firstModel, limits } = opts;
    const answers: string[] = [first];
    const names: string[] = [main.name];
    // Who answered, in the order the judge reads them: the run view's columns.
    const who: Array<{ roleKey: string; model?: string }> = [{ roleKey: main.key, ...(firstModel ? { model: firstModel } : {}) }];
    const question = latestUserText(loopRequest.messages, run.input);
    const results = await Promise.all(
      panelists.map(async (p): Promise<{ text: string; model?: string }> => {
        if (p.kind === 'agent') {
          const child = await this.runChild(run, p, p.agentId, question, limits);
          this.record(run, p, 'llm_call', { status: 'panel_answer', childRunId: child.childRunId, content: keptText(child.output), ...(child.error ? { error: child.error } : {}) }, null, { cost: child.cost, costs: child.costs, duration: child.duration, tokens: child.tokens });
          return { text: child.status === 'completed' ? child.output : '' };
        }
        const answer = await this.answerOver(run, p, loopRequest);
        this.record(run, p, 'llm_call', { status: 'panel_answer', content: keptText(answer.content) }, answer);
        return { text: answer.content, model: answer.model };
      }),
    );
    results.forEach((r, i) => {
      if (r.text && r.text.trim()) {
        answers.push(r.text);
        names.push(panelists[i].name);
        who.push({ roleKey: panelists[i].key, ...(r.model ? { model: r.model } : {}) });
      }
    });
    // The main role's own answer: its call is charged on the main role's
    // answer step (the loop's call), so this step names the model and
    // points there instead of showing a cost of nothing.
    this.record(
      run,
      main,
      'llm_call',
      { status: 'panel_answer', content: keptText(first), ...(firstModel ? { model: firstModel } : {}), costCountedIn: 'answer' },
      null,
    );

    if (answers.length < 2) {
      this.record(run, judge, 'judge', { strategy: 'panel', candidates: answers.length, agreement: 1, consensusReached: true, skipped: 'one answer' }, null);
      return { content: answers[0], agreement: 1, consensusReached: true, answers: answers.length };
    }
    const labels = responseLabels(answers.length, names);
    const verdict = await this.callModel(run, judge, {
      messages: [
        ...(judge.instructions ? [{ role: 'system' as any, content: judge.instructions }] : []),
        { role: 'user' as any, content: consensusJudgePrompt(answers, question, names) },
      ],
    });
    const threshold = 0.5;
    // Findings none of whose judge credits stood are kept: the recall pass may credit them.
    const read = parseConsensus(verdict.content, answers.length, threshold, labels, answers, { keepUncredited: true });
    // A judge that failed outright leaves the main role's answer standing.
    const fellBack = !!verdict.error || !read.answer.trim();
    let content = fellBack ? first : read.answer;
    let findings = read.findings;
    let memoNotes: MemoNote[] = [];
    if (!fellBack && findings?.length) {
      // Who raised what, read from each answer whole, then confirmed.
      findings = await this.recallCredits(run, judge, findings, labels, answers);
      findings = markExclusive(await this.confirmCredits(run, judge, findings), labels);
      // The memo must not claim more agreement than the quotes and answers back.
      const checked = checkMemo(
        content,
        findings.map((f) => ({ source: f.source, raisedBy: [...f.raisedBy, ...(f.unconfirmed ?? [])] })),
        labels,
        answers,
      );
      content = checked.memo;
      memoNotes = checked.notes;
    }
    this.record(
      run,
      judge,
      'judge',
      {
        strategy: 'panel',
        candidates: answers.length,
        agreement: read.agreement,
        consensusReached: read.consensusReached,
        threshold,
        // The columns of the run view's findings comparison, and its rows:
        // which of them raised each finding, each credit with the
        // reviewer's quote (judging.ts splitFindings, attribution.ts).
        reviewers: labels.map((label, i) => ({ label, ...who[i] })),
        ...(fellBack
          ? { fallback: 'main answer' }
          : { answer: keptText(content), ...(findings?.length ? { findings } : {}), ...(memoNotes.length ? { memoNotes } : {}) }),
      },
      verdict,
    );
    return { content, agreement: read.agreement, consensusReached: read.consensusReached, answers: answers.length };
  }

  /**
   * The recall pass (attribution.ts recallPrompt): one call per reviewer
   * over that reviewer's whole answer with the whole findings list, on the
   * cheapest model the organization can route to that holds the answer
   * (attributionCheckRole, routing objective "cheapest", the judge's
   * privacy tier and regions kept). A call that fails or a reply that
   * cannot be read is tried once more on the judge's model; a reviewer
   * still without a reading keeps the judge's credits (applyRecall). Each
   * call is a step of its own (`attribution_check`, `pass: 'recall'`) with
   * its cost, charged to the "Attribution check" line.
   */
  private async recallCredits(run: AgentRun, judge: ModelRoleCall, findings: JudgedFinding[], labels: string[], answers: string[]): Promise<JudgedFinding[]> {
    const recall = await Promise.all(
      labels.map(async (name, j) => {
        const answer = answers[j] ?? '';
        const prompt = recallPrompt(
          name,
          answer,
          findings.map((f) => ({ finding: f.finding, ...(f.source ? { source: f.source } : {}), ...(f.unconfirmed?.includes(name) && f.quotes?.[name] ? { hint: f.quotes[name] } : {}) })),
        );
        const request = { messages: [{ role: 'user' as any, content: prompt }] };
        const cheap = attributionCheckRole(judge, prompt.length);
        let check = await this.callModel(run, cheap, request);
        let entries = check.error ? null : parseRecall(check.content, findings.length);
        let by: ModelRoleCall = cheap;
        if (!entries) {
          this.record(run, cheap, 'llm_call', { status: 'attribution_check', pass: 'recall', reviewer: name, findings: findings.length, unread: true }, check);
          check = await this.callModel(run, judge, request);
          entries = check.error ? null : parseRecall(check.content, findings.length);
          by = judge;
        }
        this.record(
          run,
          by,
          'llm_call',
          {
            status: 'attribution_check',
            pass: 'recall',
            reviewer: name,
            findings: findings.length,
            ...(entries ? { quoted: entries.filter((e) => typeof e === 'object').length } : { unread: true }),
          },
          check,
        );
        return entries;
      }),
    );
    return applyRecall(findings, labels, answers, recall);
  }

  /**
   * The entailment check on a panel's credits (attribution.ts
   * entailmentPrompt), on the judge's model, in one call recorded as a
   * step of its own. Its verdicts confirm or drop each credit; a call that
   * fails or a reply that cannot be read leaves every credit unconfirmed.
   */
  private async confirmCredits(run: AgentRun, judge: ModelRoleCall, findings: JudgedFinding[]): Promise<JudgedFinding[]> {
    const items = creditsToConfirm(findings);
    if (!items.length) return confirmFindings(findings, []);
    const check = await this.callModel(run, judge, { messages: [{ role: 'user' as any, content: entailmentPrompt(items) }] });
    const verdicts = check.error ? null : parseEntailment(check.content, items.length);
    this.record(
      run,
      judge,
      'llm_call',
      { status: 'attribution_check', pass: 'entailment', credits: items.length, ...(verdicts ? { confirmed: verdicts.filter(Boolean).length } : { unread: true }) },
      check,
    );
    return confirmFindings(findings, verdicts);
  }

  /**
   * Explore, extract: every explorer is its own run of this agent on the
   * explorer's model (`metadata.actAs`), with the agent's tools, in
   * parallel; the summariser then compresses what they found into a
   * brief. A brief that does not validate throws EXTRACTED_CONTEXT_INVALID
   * rather than passing the transcripts through (docs/strategies.md).
   *
   * Each explorer makes at most `toolCallCap` tool calls (`metadata.toolCallCap`
   * on its run, held by the step processor): at the cap its tools are taken
   * away and it writes its report from what it has. No explorer with
   * findings (all timed out, failed or empty) is no brief, with a note: the
   * main role goes on alone.
   */
  async exploreAndExtract(opts: {
    run: AgentRun;
    agentId: string;
    explorers: ModelRoleCall[];
    summariser: ModelRoleCall;
    task: string;
    limits: ResolvedRunLimits;
    toolCallCap?: number;
  }): Promise<{ brief: ExtractedContext | null; note?: string }> {
    const { run, agentId, explorers, summariser, task, limits } = opts;
    const toolCallCap = opts.toolCallCap ?? EXPLORER_TOOL_CALLS_DEFAULT;
    // Each explorer gets an equal share of what is left, in each currency.
    const share = childBudget(run, limits, explorers.length);
    const found = await Promise.all(
      explorers.map(async (explorer) => {
        // An explorer looks and reports: the brief says so, and its run holds
        // only tools that read (read-only-run.ts). Only the patch phase writes.
        const child = await this.runChild(run, explorer, agentId, explorerBrief(task, toolCallCap), limits, { actAs: explorer.key, readOnly: true, toolCallCap }, share);
        this.record(
          run,
          explorer,
          'explore',
          { status: child.status, preview: child.output.substring(0, 200), ...childModels(child), ...(child.error ? { error: child.error } : {}) },
          null,
          spentBy(child),
          { childRunId: child.childRunId },
        );
        return { explorer, child };
      }),
    );
    const usable = found.filter(({ child }) => child.status === 'completed' && child.output.trim());
    if (usable.length === 0) {
      // Nothing to brief from (every explorer timed out, failed or came back
      // empty): the main role does the task on its own, without a brief,
      // rather than the run failing over spend that already happened. The
      // run says so, on a step of its own.
      const why = found
        .map(({ explorer, child }) => {
          const reason = child.error ?? child.status;
          return reason.startsWith(explorer.name) ? reason : `${explorer.name}: ${reason}`;
        })
        .join('; ');
      const timedOut = found.length > 0 && found.every(({ child }) => child.status === 'timeout');
      const note = `${timedOut ? 'Every explorer timed out' : 'No explorer came back with findings'} (${why}). The main model goes on without a brief.`;
      this.record(run, summariser, 'extract_context', { skipped: 'no findings', note }, null);
      return { brief: null, note };
    }

    const sources = usable.map(({ explorer, child }) => `### ${explorer.name}\n${child.output}`).join('\n\n---\n\n');
    const answer = await this.callModel(run, summariser, {
      messages: [
        { role: 'system' as any, content: EXTRACT_CONTEXT_INSTRUCTION },
        { role: 'user' as any, content: ['Task:', task.trim() || '(not given)', '', 'Attempts to compress:', sources].join('\n') },
      ],
    });
    if (answer.error) {
      this.record(run, summariser, 'extract_context', { error: answer.error }, answer);
      throw new Error(`The summariser could not write the brief: ${answer.error}`);
    }
    try {
      const brief = parseExtractedContext(answer.content);
      this.record(run, summariser, 'extract_context', { brief }, answer);
      return { brief };
    } catch (err) {
      this.record(run, summariser, 'extract_context', { error: (err as Error).message, raw: answer.content.substring(0, 500) }, answer);
      throw err;
    }
  }

  /**
   * A teammate, asked by the loop's model through its `ask_<key>` tool. A
   * model teammate answers with one call; an agent teammate with a child
   * run of that agent, in this run's scope.
   */
  async askTeammate(
    run: AgentRun,
    teammate: TeamRole,
    input: string,
    limits: ResolvedRunLimits,
  ): Promise<{ result?: string; error?: string }> {
    if (teammate.kind === 'agent') {
      const child = await this.runChild(run, teammate, teammate.agentId, input, limits);
      this.record(
        run,
        teammate,
        'teammate_call',
        { preview: child.output.substring(0, 200), answer: keptText(child.output), status: child.status, ...childModels(child), ...(child.error ? { error: child.error } : {}) },
        null,
        spentBy(child),
        { teammate: teammate.key, teammateName: teammate.name, request: keptText(input), childRunId: child.childRunId },
      );
      return child.status === 'completed' ? { result: child.output } : { error: child.error ?? `${teammate.name} did not finish (${child.status})` };
    }
    const answer = await this.callModel(run, teammate, {
      messages: [
        {
          role: 'system' as any,
          content: [`You are ${teammate.name}, a teammate another model has handed a piece of work to. Do that piece of work and answer it directly.`, teammate.instructions ?? '']
            .filter(Boolean)
            .join('\n\n'),
        },
        { role: 'user' as any, content: input },
      ],
    });
    this.record(
      run,
      teammate,
      'teammate_call',
      { preview: answer.content.substring(0, 200), answer: keptText(answer.content), ...(answer.error ? { error: answer.error } : {}) },
      answer,
      undefined,
      { teammate: teammate.key, teammateName: teammate.name, request: keptText(input) },
    );
    return answer.error ? { error: `${teammate.name} could not answer: ${answer.error}` } : { result: answer.content };
  }

  /**
   * A child run for a role, in this run's scope (the child inherits the
   * principal, and startRun refuses an agent that scope cannot run). Its
   * spend, per currency, and its tokens are added to this run and to the
   * role. The child may spend only what is left of this run's cap, in the
   * currencies this run has a limit for (childBudget); `budget` is a share
   * of that worked out by the caller.
   *
   * The child is driven here, step by step, until it ends (driveChild):
   * through its sleeps too (a hosted machine waking), up to its time limit.
   * One that stops for a person (input, an approval) is surfaced as
   * `waiting_input` / `waiting_approval` with what it asked, and cancelled:
   * it cannot go on without its parent's person, and it never outlives
   * this call. Its events go on this run's stream while it runs
   * (child-runs.ts).
   */
  private async runChild(
    run: AgentRun,
    role: TeamRole,
    agentId: string,
    input: string,
    limits: ResolvedRunLimits,
    metadata?: Record<string, any>,
    budget?: ReturnType<typeof childBudget>,
  ): Promise<ChildRunResult> {
    const startedAt = Date.now();
    let childRunId: string | undefined;
    let stopForwarding: (() => void) | undefined;
    let settled = false;
    try {
      // The child gets what is left of this run's time, and at most the
      // strategy's own ceiling, as its duration limit.
      const elapsed = Date.now() - new Date(run.createdAt ?? Date.now()).getTime();
      const maxDurationMs = Math.max(1_000, Math.min(CHILD_RUN_TIMEOUT_MS, limits.maxDurationMs - elapsed));
      const allowed = budget ?? childBudget(run, limits);
      const clientTools = childClientTools(run, metadata?.readOnly === true);
      const child = await this.s.startRun(agentId, run.organizationId, run.userId ?? null, input, {
        parentRunId: run.id,
        maxSteps: CHILD_RUN_MAX_STEPS,
        maxCostCents: allowed.maxCostCents,
        maxCostCentsByCurrency: allowed.maxCostCentsByCurrency,
        costCurrencies: allowed.costCurrencies,
        maxDurationMs,
        principal: principalOfRun(run),
        // Driven here, by this worker, step by step: queued, it would wait
        // behind the very job that is waiting for it.
        inline: true,
        ...(metadata ? { metadata } : {}),
        // The editor tools the parent was started with (client-tools.ts): an
        // explorer gets only the ones that read.
        ...(clientTools.length ? { clientTools } : {}),
      });
      childRunId = child.id;
      const tag = childTag(role as TeamRole & { model?: string }, child.id);
      stopForwarding = this.s.forwardChildEvents?.(child.id, run.id, tag);
      this.emit(run.id, 'child.started', { child: tag });

      const driven = await this.driveChild(run, child.id, startedAt + maxDurationMs + CHILD_WAKE_GRACE_MS);
      let done = driven.row;
      let error: string | undefined;
      let status = done?.status ?? 'unknown';
      if (driven.why === 'person') {
        // Surfaced to the parent, in words its model can act on.
        const asked = whatChildAsked(done);
        status = done!.status;
        error = `${role.name} stopped to ${status === AgentRunStatus.WAITING_APPROVAL ? 'wait for an approval' : 'ask a question'}${asked ? `: ${asked}` : ''}. Ask the person yourself if it matters.`;
        this.emit(run.id, 'child.waiting', { child: tag, status, ...(asked ? { question: asked } : {}) });
        await this.s.endChildRun?.(child.id, `Stopped: it needed a person, and ${role.name} runs for another run, which was told instead.`);
      } else if (driven.why === 'timeout') {
        status = 'timeout';
        error = `${role.name} did not finish within ${Math.round((Date.now() - startedAt) / 1000)}s.`;
        await this.s.endChildRun?.(child.id, `Stopped: it did not finish in the time its parent run could wait.`);
      } else if (driven.why === 'parent_ended') {
        status = 'cancelled';
        error = 'The run that started it ended first.';
        await this.s.endChildRun?.(child.id, PARENT_ENDED_ERROR);
      }
      if (driven.why !== 'ended') done = (await this.s.runRepository.findOne({ where: { id: child.id } })) ?? done;
      settled = true;
      // The child's own row is its spend, committed by its own steps; it
      // is added here once, to this run, in this step's commit.
      const costs = costsOf(done);
      const tokens = done?.totalTokens || 0;
      const usage = childRunUsage(done);
      addSpend(run, costs);
      run.totalTokens += tokens;
      // Every model call the child made is a call of this role.
      chargeRole(run, role, costs, tokens, usage.calls);
      error = error ?? done?.error ?? undefined;
      this.emit(run.id, 'child.ended', { child: tag, status, ...(error ? { error } : {}) });
      return {
        childRunId,
        status,
        output: asText(done?.output),
        cost: usdOf(costs),
        costs,
        tokens,
        ...(usage.inputTokens || usage.outputTokens ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } : {}),
        calls: usage.calls,
        ...(usage.models.length ? { models: usage.models } : {}),
        duration: Date.now() - startedAt,
        ...(error ? { error } : {}),
      };
    } catch (err: any) {
      chargeRole(run, role, 0, 0);
      return {
        childRunId,
        status: 'failed',
        output: '',
        cost: 0,
        tokens: 0,
        duration: Date.now() - startedAt,
        error: err?.message ?? String(err),
      };
    } finally {
      stopForwarding?.();
      // Whatever went wrong here, the child does not go on without us.
      if (childRunId && !settled) {
        await Promise.resolve(this.s.endChildRun?.(childRunId, PARENT_ENDED_ERROR)).catch(() => undefined);
      }
    }
  }

  /**
   * Step a child run until it ends, stops for a person, outlives
   * `deadline`, or this run ends. A step that leaves the child asleep (the
   * wait tool, a hosted machine still starting) or that another worker
   * holds (its queued wake) is waited out: until its `nextWakeAt`, polled at
   * most every CHILD_POLL_MS, and the parent is looked at each time.
   */
  private async driveChild(
    run: AgentRun,
    childRunId: string,
    deadline: number,
  ): Promise<{ why: 'ended' | 'person' | 'timeout' | 'parent_ended'; row: AgentRun | null }> {
    // Every step either advances the run or ends it, and the child's own
    // limits end it at the latest by maxSteps; the count is a backstop.
    let advanced = 0;
    for (;;) {
      const outcome = await this.s.processStep(childRunId);
      if (outcome === 'continue') {
        if (++advanced <= CHILD_RUN_MAX_STEPS + 1) continue;
      }
      const row = await this.s.runRepository.findOne({ where: { id: childRunId } });
      if (!row || CHILD_DONE.includes(row.status as AgentRunStatus)) return { why: 'ended', row };
      // Past the backstop and still going: given up on like one out of time, and cancelled.
      if (outcome === 'continue') return { why: 'timeout', row };
      if (row.status === AgentRunStatus.WAITING_INPUT || row.status === AgentRunStatus.WAITING_APPROVAL) return { why: 'person', row };
      const now = Date.now();
      if (now >= deadline) return { why: 'timeout', row };
      if (await this.parentEnded(run.id)) return { why: 'parent_ended', row };
      const wakeAt = row.status === AgentRunStatus.SLEEPING && row.nextWakeAt ? new Date(row.nextWakeAt).getTime() : now + this.pollMs;
      await this.sleep(Math.max(CHILD_MIN_WAIT_MS, Math.min(wakeAt - now, this.pollMs, deadline - now)));
    }
  }

  /** An event on this run's stream about a child; a stream that cannot take it never fails the child. */
  private emit(runId: string, type: string, data: Record<string, any>): void {
    try {
      this.s.emitEvent?.(runId, type, data);
    } catch {
      // The stream is for watching; the run goes on without it.
    }
  }

  /** Whether this run ended (cancelled, failed by a limit) while it waited on a child. */
  private async parentEnded(runId: string): Promise<boolean> {
    if (!runId) return false;
    const row = await this.s.runRepository.findOne({ where: { id: runId }, select: { id: true, status: true } as any });
    return !!row && CHILD_DONE.includes(row.status as AgentRunStatus);
  }

  /** Append a step this role made. */
  private record(
    run: AgentRun,
    role: TeamRole,
    type: string,
    output: Record<string, any>,
    answer: RoleAnswer | null,
    spent?: { cost: number; costs?: Costs; duration: number; tokens: number; inputTokens?: number; outputTokens?: number },
    input?: Record<string, any>,
  ): void {
    run.steps.push({
      type,
      role: stampOf(role),
      ...(input ? { input } : {}),
      output: {
        ...output,
        ...(answer?.model ? { model: answer.model } : {}),
        ...(answer?.providerId ? { providerId: answer.providerId } : {}),
        ...(answer?.routing ? { routing: answer.routing } : {}),
      },
      cost: answer ? answer.cost : spent?.cost ?? 0,
      costs: answer ? spentCosts(answer) : spentCosts(spent ?? null),
      ...(answer
        ? { tokens: { input: answer.inputTokens, output: answer.outputTokens } }
        : spent?.inputTokens || spent?.outputTokens
          ? { tokens: { input: spent.inputTokens ?? 0, output: spent.outputTokens ?? 0 } }
          : {}),
      duration: answer ? answer.duration : spent?.duration ?? 0,
      timestamp: new Date().toISOString(),
      ...(answer?.error ? { error: answer.error } : {}),
    } as AgentRun['steps'][number]);
  }
}

/** What a child run spent, as its parent's step records it. */
function spentBy(child: ChildRunResult): { cost: number; costs?: Costs; duration: number; tokens: number; inputTokens?: number; outputTokens?: number } {
  return {
    cost: child.cost,
    costs: child.costs,
    duration: child.duration,
    tokens: child.tokens,
    ...(child.inputTokens !== undefined ? { inputTokens: child.inputTokens, outputTokens: child.outputTokens } : {}),
  };
}

export type { AgentRoleCall };
