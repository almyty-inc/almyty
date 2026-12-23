import { Agent } from '../../entities/agent.entity';
import { AgentRun } from '../../entities/agent-run.entity';
import { Organization } from '../../entities/organization.entity';
import { CapTrip, CostCap, capTrip, describeCapTrip, parseCap } from '../../common/cost-caps';
import { costsOf, normaliseCurrency } from '../../common/money';

/** The currency an organization works in: its setting, USD when unset. Caps without a currency of their own are in it, and "cheapest" ranks it first. */
export function organizationCurrency(org?: Pick<Organization, 'settings'> | null): string {
  return normaliseCurrency((org?.settings as any)?.currency);
}

/** The same, read by id through any entity manager; USD when it cannot be read. */
export async function organizationCurrencyOf(
  manager: { findOne: (...args: any[]) => Promise<any> } | null | undefined,
  organizationId: string | null | undefined,
): Promise<string> {
  if (!manager || !organizationId) return normaliseCurrency(null);
  try {
    const org = await manager.findOne(Organization, { where: { id: organizationId }, select: { id: true, settings: true } });
    return organizationCurrency(org ?? null);
  } catch {
    return normaliseCurrency(null);
  }
}

/**
 * Run limits: the single set of ceilings that bound one agent run.
 *
 * There is exactly one run-scoped ledger and it is the `agent_runs` row
 * itself — `currentStep`, `totalTokens`, `totalCost`, `executionTime`,
 * and `recursionDepth`. Nothing here introduces a second accumulator.
 * A nested run (sub-agent, collaboration, a future recursive call)
 * inherits its parent's resolved limits and increments
 * `recursionDepth`, so nesting stays inside the same budget rather
 * than starting a fresh one alongside it.
 *
 * Resolution is min-wins across four scopes:
 *
 *   hard ceiling  (env, operator-owned)  <- nothing can exceed this
 *   organization  (organization.agentDefaults)
 *   agent         (agent.agentConfig.runLimits)
 *   run           (per-call overrides, e.g. AgentRun.limits)
 *
 * The narrower scope may only tighten. An agent cannot raise its own
 * ceiling above organization policy, and neither can raise it above the
 * operator's hard ceiling. Resolution happens at the point of use, not
 * at save time, so tightening org policy takes effect on the next run
 * without rewriting any agent rows.
 */

/** What happens when the context budget is reached mid run. */
export type TruncationPolicy = 'drop_oldest' | 'summarise' | 'fail';

/** How a failed tool call's error text re-enters the model's context. */
export type ToolErrorFeedback = 'full' | 'summarised' | 'suppressed';

export interface RunLimitsInput {
  /** Hard cap on autonomous loop iterations. */
  maxSteps?: number;
  /** Max total tokens across the run. */
  maxTokens?: number;
  /** Max spend for the run, in cents of the organization's currency (organizationCurrency). */
  maxCostCents?: number;
  /**
   * Max spend in other currencies, cents of each ({ EUR: 80 }). A run uses
   * only models priced in a currency it has a limit for, so this is how an
   * agent is allowed a model priced in another currency than the
   * organization's (common/cost-caps.ts).
   */
  maxCostCentsByCurrency?: Record<string, number>;
  /**
   * Only these currencies, whatever the other scopes allow: what a nested
   * run carries from the run that started it, so it cannot spend in a
   * currency its parent has no limit for.
   */
  costCurrencies?: string[];
  /** Wall-clock timeout for the run. */
  maxDurationMs?: number;
  maxToolCalls?: number;
  /** How deep sub-agent / recursive nesting may go. Depth 0 is the run itself. */
  maxRecursionDepth?: number;
  truncationPolicy?: TruncationPolicy;
  toolErrorRetries?: number;
  toolErrorFeedback?: ToolErrorFeedback;
}

export interface ResolvedRunLimits {
  maxSteps: number;
  maxTokens: number;
  /** The cost cap in `currency`, cents. The same number as costCap[currency]. */
  maxCostCents: number;
  /** The organization's currency, which maxCostCents is in. */
  currency?: string;
  /** The cost cap per currency, cents of each. Optional for limits built by hand; costCapOf fills it in. */
  costCap?: CostCap;
  maxDurationMs: number;
  maxToolCalls: number;
  maxRecursionDepth: number;
  truncationPolicy: TruncationPolicy;
  toolErrorRetries: number;
  toolErrorFeedback: ToolErrorFeedback;
}

/** A resolved limit's cost cap per currency: its map, or for one built by hand, maxCostCents in its currency. */
export function costCapOf(limits: Pick<ResolvedRunLimits, 'maxCostCents' | 'currency' | 'costCap'>): CostCap {
  if (limits.costCap) return limits.costCap;
  return { [normaliseCurrency(limits.currency)]: limits.maxCostCents };
}

/**
 * Applied when no scope specifies a value. These match the defaults
 * already in the codebase (maxSteps 50 from the agent_runs column,
 * toolErrorRetries 3 from tool-executor.service.ts) rather than
 * introducing new ones: churning an existing default would quietly
 * change behaviour for every agent that never configured a ceiling.
 * The default cost cap is in the organization's currency only.
 */
export const DEFAULT_RUN_LIMITS: ResolvedRunLimits = Object.freeze({
  maxSteps: 50,
  maxTokens: 500_000,
  maxCostCents: 100,
  maxDurationMs: 15 * 60 * 1000,
  maxToolCalls: 100,
  maxRecursionDepth: 3,
  truncationPolicy: 'drop_oldest',
  toolErrorRetries: 3,
  toolErrorFeedback: 'full',
});

/**
 * The operator's ceiling. Read from the environment so a self-hoster can
 * raise or lower it for their whole deployment, and so no agent, no
 * organization admin, and no API caller can raise it from inside the
 * product. This is what stops a runaway agent.
 */
export const HARD_CEILING_ENV_KEYS = Object.freeze({
  maxSteps: 'RUN_LIMIT_MAX_STEPS',
  maxTokens: 'RUN_LIMIT_MAX_TOKENS',
  maxCostCents: 'RUN_LIMIT_MAX_COST_CENTS',
  maxDurationMs: 'RUN_LIMIT_MAX_DURATION_MS',
  maxToolCalls: 'RUN_LIMIT_MAX_TOOL_CALLS',
  maxRecursionDepth: 'RUN_LIMIT_MAX_RECURSION_DEPTH',
});

const HARD_CEILING_FALLBACK = Object.freeze({
  maxSteps: 100,
  maxTokens: 2_000_000,
  maxCostCents: 500,
  maxDurationMs: 60 * 60 * 1000,
  maxToolCalls: 200,
  maxRecursionDepth: 5,
});

type NumericLimitKey = keyof typeof HARD_CEILING_FALLBACK;

const NUMERIC_LIMIT_KEYS = Object.keys(HARD_CEILING_FALLBACK) as NumericLimitKey[];

/**
 * Restrictiveness ranking for the enum limits, most restrictive first.
 * Min-wins applies to these the same way it applies to the numbers: an
 * agent may tighten what the organization set, never loosen it.
 */
const TRUNCATION_RANK: TruncationPolicy[] = ['fail', 'summarise', 'drop_oldest'];
const TOOL_ERROR_FEEDBACK_RANK: ToolErrorFeedback[] = ['suppressed', 'summarised', 'full'];

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === 'string' ? Number(value) : (value as number);
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return undefined;
  return Math.floor(n);
}

/** Read the operator ceiling out of an env-shaped bag, falling back per key. */
export function hardCeiling(env: Record<string, any> = process.env): Record<NumericLimitKey, number> {
  const out = {} as Record<NumericLimitKey, number>;
  for (const key of NUMERIC_LIMIT_KEYS) {
    out[key] = positiveInt(env[HARD_CEILING_ENV_KEYS[key]]) ?? HARD_CEILING_FALLBACK[key];
  }
  return out;
}

/**
 * Organization-level ceiling. `agentDefaults.maxCostPerRun` is in whole
 * currency units (it predates the cents convention), so it is converted
 * here rather than at every call site.
 */
export function organizationRunLimits(org?: Organization | null): RunLimitsInput {
  const defaults = org?.agentDefaults;
  if (!defaults) return {};
  const limits: RunLimitsInput = {};
  const steps = positiveInt(defaults.maxStepsPerRun);
  if (steps !== undefined) limits.maxSteps = steps;
  const cost = typeof defaults.maxCostPerRun === 'number' ? defaults.maxCostPerRun : undefined;
  if (cost !== undefined && cost > 0) limits.maxCostCents = Math.floor(cost * 100);
  // Limits in other currencies than the organization's, whole units of each.
  const other = parseCap((defaults as any).maxCostPerRunByCurrency);
  if (Object.keys(other).length > 0) {
    limits.maxCostCentsByCurrency = Object.fromEntries(Object.entries(other).map(([code, units]) => [code, Math.floor(units * 100)]));
  }
  return limits;
}

/** Agent-level ceiling, edited in the builder's Run limits section. */
export function agentRunLimits(agent?: Agent | null): RunLimitsInput {
  return (agent?.agentConfig as any)?.runLimits ?? {};
}

/**
 * Run-scoped request: whatever the caller asked for. `AgentRun.maxSteps`
 * is a column rather than part of the `limits` json, so it is folded in
 * here to keep every caller reading one shape.
 */
export function runRequestedLimits(run?: Partial<AgentRun> | null): RunLimitsInput {
  if (!run) return {};
  const requested: RunLimitsInput = { ...(run.limits ?? {}) };
  const steps = positiveInt(run.maxSteps);
  if (steps !== undefined && requested.maxSteps === undefined) requested.maxSteps = steps;
  return requested;
}

function mostRestrictive<T extends string>(rank: T[], values: Array<T | undefined>): T | undefined {
  let best: T | undefined;
  for (const value of values) {
    if (value === undefined) continue;
    const index = rank.indexOf(value);
    if (index < 0) continue;
    if (best === undefined || index < rank.indexOf(best)) best = value;
  }
  return best;
}

export interface ResolveRunLimitsArgs {
  organization?: Organization | null;
  agent?: Agent | null;
  run?: Partial<AgentRun> | null;
  /** Explicit per-call overrides that are not on the run row yet. */
  requested?: RunLimitsInput;
  env?: Record<string, any>;
}

/**
 * Resolve the ceilings that apply to one run. Min-wins across every
 * scope, then clamped to the operator hard ceiling. Call this at the
 * point of use; do not persist the result as policy.
 */
export function resolveRunLimits(args: ResolveRunLimitsArgs = {}): ResolvedRunLimits {
  const ceiling = hardCeiling(args.env);
  const scopes: RunLimitsInput[] = [
    organizationRunLimits(args.organization),
    agentRunLimits(args.agent),
    runRequestedLimits(args.run),
    args.requested ?? {},
  ];

  const resolved = { ...DEFAULT_RUN_LIMITS } as ResolvedRunLimits;

  for (const key of NUMERIC_LIMIT_KEYS) {
    const candidates = scopes
      .map((scope) => positiveInt(scope[key]))
      .filter((n): n is number => n !== undefined);
    // No scope asked for anything, so the default stands. Either way the
    // operator ceiling is the last word.
    const wanted = candidates.length > 0 ? Math.min(...candidates) : DEFAULT_RUN_LIMITS[key];
    resolved[key] = Math.min(wanted, ceiling[key]);
  }

  // The cost cap per currency (common/cost-caps.ts). maxCostCents is in
  // the organization's currency, resolved above; a limit in another
  // currency exists only where a scope names one, min-wins the same way.
  // The operator's ceiling for a currency is RUN_LIMIT_MAX_COST_CENTS_<CODE>
  // when set, else RUN_LIMIT_MAX_COST_CENTS: a ceiling on each currency's
  // own limit, never a rate between currencies.
  const currency = organizationCurrency(args.organization);
  const env = args.env ?? process.env;
  const ceilingIn = (code: string) => positiveInt(env[`${HARD_CEILING_ENV_KEYS.maxCostCents}_${code}`]) ?? ceiling.maxCostCents;
  const cap: CostCap = {};
  for (const scope of scopes) {
    for (const [code, cents] of Object.entries(parseCap(scope.maxCostCentsByCurrency))) {
      const n = Math.floor(cents);
      cap[code] = code in cap ? Math.min(cap[code], n) : n;
    }
  }
  const ownScoped = cap[currency];
  resolved.maxCostCents = Math.min(ownScoped ?? resolved.maxCostCents, resolved.maxCostCents, ceilingIn(currency));
  cap[currency] = resolved.maxCostCents;
  for (const code of Object.keys(cap)) cap[code] = Math.min(cap[code], ceilingIn(code));
  // A nested run's restriction: only the currencies its parent can hold.
  const restrictions = scopes.map((s) => s.costCurrencies).filter((c): c is string[] => Array.isArray(c));
  for (const allowed of restrictions) {
    const codes = allowed.map((c) => normaliseCurrency(c));
    for (const code of Object.keys(cap)) if (!codes.includes(code)) delete cap[code];
  }
  resolved.currency = currency;
  resolved.costCap = cap;

  resolved.truncationPolicy =
    mostRestrictive(
      TRUNCATION_RANK,
      scopes.map((s) => s.truncationPolicy),
    ) ?? DEFAULT_RUN_LIMITS.truncationPolicy;

  resolved.toolErrorFeedback =
    mostRestrictive(
      TOOL_ERROR_FEEDBACK_RANK,
      scopes.map((s) => s.toolErrorFeedback),
    ) ?? DEFAULT_RUN_LIMITS.toolErrorFeedback;

  const retries = scopes
    .map((s) => (typeof s.toolErrorRetries === 'number' && s.toolErrorRetries >= 0
      ? Math.floor(s.toolErrorRetries)
      : undefined))
    .filter((n): n is number => n !== undefined);
  resolved.toolErrorRetries =
    retries.length > 0 ? Math.min(...retries) : DEFAULT_RUN_LIMITS.toolErrorRetries;

  return resolved;
}

/**
 * Machine-readable reason codes, each paired with an explanation a
 * person can act on. A run that trips a limit fails with the code AND
 * the sentence, never a silent stop, so the caller can decide whether to
 * retry smaller, raise the ceiling, or escalate.
 */
export const RUN_LIMIT_REASONS = Object.freeze({
  MAX_STEPS_EXCEEDED:
    'The run reached its maximum number of steps. Raise max steps on the agent, or split the work across more than one run.',
  BUDGET_EXCEEDED:
    "The run reached its cost cap. Raise the spending cap under the agent's Run limits (up to what your organization and deployment allow), or reduce how much work each run does.",
  TIMEOUT:
    'The run reached its wall-clock timeout. Raise the timeout on the agent, or move long work to a scheduled run.',
  TOKEN_LIMIT_EXCEEDED:
    'The run reached its token budget. Raise the token budget, or turn on context compaction so older turns are summarised instead of accumulating.',
  TOOL_CALL_LIMIT_EXCEEDED:
    'The run reached its maximum number of tool calls. Raise the tool-call limit, or narrow which tools the agent may reach.',
  RECURSION_DEPTH_EXCEEDED:
    'The run nested sub-agents deeper than the allowed recursion depth. Flatten the agent graph, or raise the recursion depth.',
  CONTEXT_BUDGET_EXCEEDED:
    'The context budget was reached and the truncation policy is set to fail. Switch the policy to drop oldest or summarise to let the run continue.',
});

export type RunLimitReasonCode = keyof typeof RUN_LIMIT_REASONS;

export interface RunLimitTrip {
  code: RunLimitReasonCode;
  message: string;
}

export function describeLimitTrip(code: RunLimitReasonCode): RunLimitTrip {
  return { code, message: RUN_LIMIT_REASONS[code] };
}

/**
 * What a run that hit its cost cap is told. Hitting the default cap
 * ($1 per run, in the organization's currency, when nobody set one) says
 * so and that it can be raised: people read "cost cap" as a fixed limit,
 * when the agent's own spending cap may go higher, up to the
 * organization's and the deployment's.
 */
export function budgetMessage(over: CapTrip, limits: Pick<ResolvedRunLimits, 'currency'>): string {
  const spent = describeCapTrip(over);
  const atDefault = !over.noLimit && over.currency === normaliseCurrency(limits.currency) && over.limitCents === DEFAULT_RUN_LIMITS.maxCostCents;
  if (!atDefault) return `${RUN_LIMIT_REASONS.BUDGET_EXCEEDED} (${spent})`;
  return `The run reached the default cost cap of ${over.currency} ${(DEFAULT_RUN_LIMITS.maxCostCents / 100).toFixed(2)} per run (${spent}). Set a higher spending cap under the agent's Run limits to let runs like this finish; it can go up to what your organization and deployment allow.`;
}

/**
 * The steps a run has spent against maxSteps: every step but the ones it
 * only slept through while its hosted machine started
 * (`workingMemory.machineWaitSteps`, counted by the step processor's
 * retryWakingCalls). Those steps ask no model and run nothing; the wake
 * budget bounds them. Counted, a cold start (about 80 s at one retry every
 * 3 s on staging) spent half of the default 50 steps, and a run with a
 * small step limit failed MAX_STEPS_EXCEEDED before its machine was up.
 */
export function stepsSpent(run: Pick<AgentRun, 'currentStep'> & { workingMemory?: Record<string, any> | null }): number {
  const waits = Number(run.workingMemory?.machineWaitSteps) || 0;
  return Math.max(0, run.currentStep - waits);
}

/**
 * Evaluate the ledger against the resolved ceilings.
 *
 * Cost: the run's spend per currency (`costs`, whole units) is held to
 * the cost cap per currency (`costCap`, cents), each currency against its
 * own limit (common/cost-caps.ts). Spend in a currency the cap has no
 * limit for trips it: nothing could hold it.
 */
export function checkRunLimits(
  run: Pick<
    AgentRun,
    'currentStep' | 'totalCost' | 'totalTokens' | 'createdAt'
  > & { costs?: Record<string, number> | null; recursionDepth?: number; toolCallCount?: number; workingMemory?: Record<string, any> | null },
  limits: ResolvedRunLimits,
  now: number = Date.now(),
): RunLimitTrip | null {
  if (stepsSpent(run) >= limits.maxSteps) return describeLimitTrip('MAX_STEPS_EXCEEDED');
  const over = capTrip(costsOf(run), costCapOf(limits), { inclusive: true });
  if (over) return { ...describeLimitTrip('BUDGET_EXCEEDED'), message: budgetMessage(over, limits) };
  if (run.createdAt && now - new Date(run.createdAt).getTime() > limits.maxDurationMs) {
    return describeLimitTrip('TIMEOUT');
  }
  if ((run.totalTokens ?? 0) >= limits.maxTokens) return describeLimitTrip('TOKEN_LIMIT_EXCEEDED');
  if ((run.toolCallCount ?? 0) >= limits.maxToolCalls) {
    return describeLimitTrip('TOOL_CALL_LIMIT_EXCEEDED');
  }
  if ((run.recursionDepth ?? 0) > limits.maxRecursionDepth) {
    return describeLimitTrip('RECURSION_DEPTH_EXCEEDED');
  }
  return null;
}

/**
 * How a failed tool call's error text re-enters the model's context.
 *
 *   full        the error verbatim, which is what the model needs to
 *               actually correct course
 *   summarised  first line only, capped, for errors that are large or
 *               may echo request payloads back into context
 *   suppressed  the fact of failure without the text, for tools whose
 *               errors can carry data the model should not see
 *
 * Truncation is deliberate rather than clever: a summariser here would
 * be another model call inside the failure path.
 */
export function formatToolError(
  error: string | undefined,
  policy: ToolErrorFeedback,
): string {
  const text = (error ?? '').trim() || 'unknown error';
  switch (policy) {
    case 'suppressed':
      return 'Error: the tool call failed. Details withheld by policy.';
    case 'summarised': {
      const firstLine = text.split('\n')[0];
      const capped =
        firstLine.length > TOOL_ERROR_SUMMARY_CHARS
          ? `${firstLine.slice(0, TOOL_ERROR_SUMMARY_CHARS)}...`
          : firstLine;
      return `Error: ${capped}`;
    }
    case 'full':
    default:
      return `Error: ${text}`;
  }
}

/** Cap for the summarised tool-error policy. */
export const TOOL_ERROR_SUMMARY_CHARS = 200;
