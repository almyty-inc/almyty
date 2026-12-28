/**
 * Who did what in an autonomous run, and what it cost.
 *
 * An autonomous agent's models are several roles (main, drafter, checker,
 * panelists...). The engine stamps each model-call step with the role that
 * made it, and the run's metadata with a cost line per role. These render
 * that: a role line on each step and a "Cost by role" table on the run.
 * Runs from before roles existed carry none of it and render as before.
 */
import { ArrowUpRight, Bot, Cpu } from 'lucide-react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'

import { Badge } from '@/components/ui/badge'
import { Disclosure } from '@/components/ui/disclosure'
import { PURPOSE_LABELS, STRATEGY_LABELS } from '@/components/agents/builder/agent-models'
import type { AgentRun, AgentRunStep } from '@/types'
import type { AutonomousStrategyKey, RoleCost, RolePurpose } from '@/types/agent-models'
import type { RouteAttribution } from '@/types/models'
import { RoutingAttribution } from './routing-attribution'
import { cn, pluralized } from '@/lib/utils'
import { addCosts, costsOf, costsTitle, formatCosts } from '@/lib/format'
import { llmProvidersQuery } from '@/lib/llm-providers-query'
import { providerTypeLabels } from '@/components/llm-providers/provider-type-config'

function purposeLabel(purpose: string): string {
  if (purpose === 'specialist') return 'Specialist'
  // A coding CLI's model calls on a hosted machine (backend agents/machine-spend.ts).
  if (purpose === 'machine') return 'Hosted machine'
  if (purpose === 'other') return ''
  return PURPOSE_LABELS[purpose as RolePurpose] ?? purpose
}

/**
 * A role's purpose shown beside its name, or null when it would only
 * repeat it: the main role is named "Main", and the step line and the
 * "Cost by role" row read "Main Main" / "Main | Main".
 */
export function purposeBesideName(purpose: string, name: unknown): string | null {
  const label = purposeLabel(purpose)
  if (!label) return null
  return label.trim().toLowerCase() === String(name ?? '').trim().toLowerCase() ? null : label
}

function tokenCount(tokens: RoleCost['tokens'] | undefined): number {
  if (typeof tokens === 'number') return tokens
  if (tokens && typeof tokens === 'object') return (tokens.input || 0) + (tokens.output || 0)
  return 0
}


/** The model a step ran on: the routed card when the router chose, else the pinned model. */
export function stepModel(step: AgentRunStep): string | undefined {
  const out = step.output && typeof step.output === 'object' ? step.output : {}
  return out.routing?.vendorModelId || out.model || undefined
}

/** Steps whose meaning a sentence says better than their raw JSON. */
const SUMMARISED_TYPES = new Set(['judge', 'explore', 'extract_context', 'teammate_call'])

export function hasStepSummary(step: AgentRunStep): boolean {
  return SUMMARISED_TYPES.has(step.type)
}

function truncate(text: unknown, n = 160): string {
  const s = typeof text === 'string' ? text : text === undefined || text === null ? '' : JSON.stringify(text)
  return s.length > n ? `${s.slice(0, n - 1)}…` : s
}

/** One sentence on what a step of the multi-model loop did, or null for an ordinary step. */
export function stepSummary(step: AgentRunStep): string | null {
  const out = step.output && typeof step.output === 'object' ? step.output : {}
  const input = step.input && typeof step.input === 'object' ? step.input : {}
  switch (step.type) {
    case 'llm_call':
      switch (out.status) {
        case 'drafted':
          return 'Drafted an answer for the checker'
        case 'escalated':
          return 'The draft failed the check; the main role redoes this step'
        case 'revising':
          return 'Revising after a failed check'
        case 'candidate':
          return typeof out.candidate === 'number' ? `Candidate ${out.candidate}` : 'Candidate answer'
        case 'panel_answer':
          return 'Panel answer'
        case 'no_answer': {
          // A reply with no answer in it: empty, or cut off at the output limit.
          const reason = typeof out.reason === 'string' && out.reason ? out.reason : 'the model gave no answer'
          const said = reason.charAt(0).toUpperCase() + reason.slice(1)
          return out.retried ? `No answer: ${said}. Asked again.` : `No answer: ${said}.`
        }
        default:
          return null
      }
    case 'judge': {
      const n = typeof out.candidates === 'number' ? out.candidates : undefined
      if (out.strategy === 'panel') {
        const parts = [`Judged a panel${n ? ` of ${n}` : ''}`]
        if (typeof out.consensusReached === 'boolean') parts.push(out.consensusReached ? 'they agreed' : 'no consensus')
        if (typeof out.agreement === 'number') parts.push(`${Math.round(out.agreement * 100)}% agreement`)
        return parts.join(', ')
      }
      if (typeof out.picked === 'number') return `Picked candidate ${out.picked}${n ? ` of ${n}` : ''}`
      return n ? `Compared ${pluralized(n, 'candidate')}` : 'Judged the candidates'
    }
    case 'explore': {
      const run = typeof input.childRunId === 'string' ? ` ${input.childRunId.slice(0, 8)}` : ''
      const status = out.status ? `: ${out.status}` : ''
      const preview = out.preview ? ` — ${truncate(out.preview)}` : ''
      return `Explorer run${run}${status}${preview}`
    }
    case 'extract_context':
      return out.brief ? `Brief: ${truncate(out.brief)}` : 'Wrote the brief'
    case 'teammate_call': {
      // The name set on the page ("Security reviewer (DeepSeek)"), not the role's key.
      const named = [input.teammateName, step.role?.name].find((v) => typeof v === 'string' && v.trim())
      const who = named ?? (typeof input.teammate === 'string' ? input.teammate : 'a teammate')
      return `Handed work to ${who}${out.preview && !out.answer ? ` — ${truncate(out.preview)}` : ''}`
    }
    default:
      return null
  }
}

/**
 * A teammate's tool id (`ask_teammate_1`) to the name set on the page, from
 * the run's cost lines: the engine offers a teammate as `ask_<key>` and
 * keeps its name on `roleCosts[key]`. For steps recorded before the call
 * carried its own label.
 */
export function teammateToolLabels(run: Pick<AgentRun, 'metadata'>): Record<string, string> {
  const roleCosts = run.metadata?.roleCosts
  const out: Record<string, string> = {}
  if (!roleCosts || typeof roleCosts !== 'object') return out
  for (const [key, line] of Object.entries(roleCosts as Record<string, RoleCost>)) {
    if (line?.purpose === 'teammate' && typeof line.name === 'string' && line.name.trim()) out[`ask_${key}`] = line.name
  }
  return out
}

/** The specialist a step handed work to: another agent of the organization, and the run it started for it. */
export interface StepSpecialist {
  agentId: string
  name: string | null
  childRunId: string | null
}

export function stepSpecialist(step: AgentRunStep): StepSpecialist | null {
  if (step?.type !== 'sub_agent_call') return null
  const input = step.input && typeof step.input === 'object' ? step.input : {}
  if (typeof input.agentId !== 'string') return null
  return {
    agentId: input.agentId,
    name: typeof input.agentName === 'string' && input.agentName ? input.agentName : null,
    childRunId: typeof input.childRunId === 'string' && input.childRunId ? input.childRunId : null,
  }
}

/** Who a specialist step handed work to, with a link to the run it started for it. */
export function SpecialistLine({ step }: { step: AgentRunStep }) {
  const who = stepSpecialist(step)
  if (!who) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="step-specialist">
      <Bot className="h-3 w-3 text-muted-foreground" aria-hidden />
      <span>
        Handed work to <span className="font-medium">{who.name ?? 'a specialist'}</span>
      </span>
      {who.childRunId && (
        <Link
          to={`/agents/${who.agentId}/runs/${who.childRunId}`}
          className="inline-flex items-center gap-0.5 font-medium text-primary hover:underline"
          data-testid="step-specialist-run"
        >
          Open its run
          <ArrowUpRight className="h-3 w-3" aria-hidden />
        </Link>
      )}
    </div>
  )
}

/**
 * The run's spend that no row accounts for, as a line of its own, or null.
 * Run bb646519's rows summed to $0.89 of its $1.82: its context summaries
 * (compaction) were added to the total and to no role. The backend now
 * charges them to a 'context_summary' line; runs recorded before, and any
 * other spend without a role, show here so the rows add up to the header.
 */
export function unaccountedCost(run: Pick<AgentRun, 'totalCost' | 'costs'>, lines: Record<string, Pick<CostLine, 'cost' | 'costs'>>): CostLine | null {
  const accounted = Object.values(lines).reduce<Record<string, number>>((sum, l) => addCosts(sum, costsOf(l)), {})
  const left = remainder(costsOf({ cost: run.totalCost, costs: run.costs }), accounted)
  // Rounding dust is no line.
  for (const [currency, amount] of Object.entries(left)) if (amount < 0.00005) delete left[currency]
  if (Object.keys(left).length === 0) return null
  return { name: 'Other (context summaries, retries)', purpose: 'other', calls: 0, cost: left.USD ?? 0, costs: left }
}

/** A currency map minus another, never below zero, zero entries left out. */
function remainder(total: Record<string, number>, spent: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [currency, amount] of Object.entries(total)) {
    const left = Math.round((Number(amount) - (spent[currency] ?? 0)) * 1e10) / 1e10
    if (left > 0) out[currency] = left
  }
  return out
}

/**
 * The specialists' spend, a line per specialist: what each run it started
 * cost (on the step). The engine adds a child run's spend to the run's
 * total but not to `roleCosts`, so "Cost by role" read "Main $0.02" of a
 * $0.08 run. Steps that carry no spend of their own share one
 * "Specialists" line: what the run cost beyond its roles.
 */
/** A line of "Cost by role". A specialist's has no token count: its run's tokens are its own. */
export type CostLine = Omit<RoleCost, 'tokens'> & { tokens?: RoleCost['tokens']; /** The model a checker's line ran on. */ model?: string }

export function specialistCosts(run: AgentRun, roles: Record<string, RoleCost>): Record<string, CostLine> {
  const steps = Array.isArray(run.steps) ? run.steps : []
  const out: Record<string, CostLine> = {}
  let unpriced = 0
  for (const step of steps) {
    const who = stepSpecialist(step)
    if (!who) continue
    const costs = costsOf(step)
    if (Object.keys(costs).length === 0) {
      unpriced++
      continue
    }
    const key = `specialist:${who.agentId}`
    const line = out[key] ?? { name: who.name ?? 'Specialist', purpose: 'specialist', calls: 0, cost: 0, costs: {} }
    line.calls += 1
    line.costs = addCosts(line.costs, costs)
    line.cost = line.costs.USD ?? 0
    out[key] = line
  }
  if (unpriced > 0) {
    const accounted = [...Object.values(roles), ...Object.values(out)].reduce<Record<string, number>>((sum, l) => addCosts(sum, costsOf(l)), {})
    const left = remainder(costsOf({ cost: run.totalCost, costs: run.costs }), accounted)
    if (Object.keys(left).length > 0) {
      out.specialists = { name: 'Specialists', purpose: 'specialist', calls: unpriced, cost: left.USD ?? 0, costs: left }
    }
  }
  return out
}

/** The role and model that acted on a step, with its routing attribution when routed. */
export function StepRoleLine({ step }: { step: AgentRunStep }) {
  const role = step.role
  const model = stepModel(step)
  const routing = step.output && typeof step.output === 'object' ? (step.output.routing as RouteAttribution | undefined) : undefined
  if (!role && !model) return null
  return (
    <div className="space-y-0.5" data-testid="step-role">
      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        {role && (
          <>
            {role.kind === 'agent' ? (
              <Bot className="h-3 w-3 text-muted-foreground" aria-hidden />
            ) : (
              <Cpu className="h-3 w-3 text-muted-foreground" aria-hidden />
            )}
            <span className="font-medium">{role.name}</span>
            {/* "Main Main": the purpose only when it says more than the name. */}
            {purposeBesideName(role.purpose, role.name) && (
              <Badge variant="outline" className="text-[10px]">{purposeLabel(role.purpose)}</Badge>
            )}
          </>
        )}
        {model && !routing && <span className="font-mono text-muted-foreground">{model}</span>}
        {step.tokens && (step.tokens.input || step.tokens.output) ? (
          <span className="text-muted-foreground">
            {(step.tokens.input || 0).toLocaleString()} in / {(step.tokens.output || 0).toLocaleString()} out
          </span>
        ) : null}
      </div>
      {routing?.vendorModelId && <RoutingAttribution routing={routing} />}
    </div>
  )
}

/**
 * The answer check's spend on a run that did not put it in `roleCosts`:
 * its `verify` steps with no role. Runs recorded before the check had a
 * line of its own left it out, so "Cost by role" did not add up to the
 * run's cost (run 92f17cec: the check was $0.0453 of $0.0623).
 */
function unchargedChecks(run: AgentRun, roleCosts: Record<string, RoleCost>): RoleCost | null {
  if (roleCosts.answer_check) return null
  const steps = (Array.isArray(run.steps) ? run.steps : []).filter((s) => s?.type === 'verify' && !s.role && Object.keys(costsOf(s)).length > 0)
  if (steps.length === 0) return null
  // Per currency: a check priced in EUR is added to the EUR spend, never to the dollars.
  const costs = steps.reduce<Record<string, number>>((sum, s) => addCosts(sum, costsOf(s)), {})
  return {
    name: 'Answer check',
    purpose: 'checker',
    calls: steps.length,
    cost: costs.USD ?? 0,
    costs,
    tokens: steps.reduce((sum, s) => sum + tokenCount(s.tokens as RoleCost['tokens']), 0),
  }
}

/** One checker's verdict on a verify step and what it spent (the backend's checkerVerdicts). */
export interface CheckerSpend {
  checker?: string
  verdict?: string
  error?: string
  note?: string
  model?: string
  providerId?: string
  routing?: RouteAttribution
  cost?: number
  costs?: Record<string, number>
  tokens?: { input?: number; output?: number }
}

/** The checkers of a verify step that say what they spent; none on steps recorded before they did. */
export function checkersWithSpend(step: AgentRunStep): CheckerSpend[] {
  const out = step?.output && typeof step.output === 'object' ? step.output : {}
  const list: unknown[] = Array.isArray(out.checkers) ? out.checkers : []
  return list.filter(
    (c): c is CheckerSpend =>
      !!c && typeof c === 'object' && (Object.keys(costsOf(c as CheckerSpend)).length > 0 || tokenCount((c as CheckerSpend).tokens as RoleCost['tokens']) > 0),
  )
}

/** The model a checker ran on: the routed card when the router chose, else its own. */
export function checkerModel(checker: CheckerSpend): string | undefined {
  return checker.routing?.vendorModelId || checker.model || undefined
}

/** The name the backend gives a checker the panel did not name: checker_1, checker_2, ... */
const UNNAMED_CHECKER = /^checker_\d+$/

/**
 * Who a checker is, as a person reads it: the reviewer's name set in the
 * panel ("Moonshot", "DeepSeek"), else its vendor; the model goes beside it.
 */
export function checkerName(checker: CheckerSpend, providerLabel: ProviderLabel = noLabel): string | undefined {
  const own = checker.checker?.trim()
  if (own && !UNNAMED_CHECKER.test(own)) return own
  return providerLabel(checker.providerId) ?? own ?? undefined
}

/** A provider connection's vendor name by id, when the run view knows it. */
export type ProviderLabel = (providerId: string | undefined) => string | undefined

const noLabel: ProviderLabel = () => undefined

/** The organization's providers by vendor name ("DeepSeek", not the connection's free-text name), read only when needed. */
export function useProviderLabel(enabled: boolean): ProviderLabel {
  const { data } = useQuery({ ...llmProvidersQuery, enabled })
  const providers: Array<{ id: string; type?: string; name?: string }> = Array.isArray(data) ? data : []
  return (providerId) => {
    if (!providerId) return undefined
    const provider = providers.find((p) => p.id === providerId)
    if (!provider) return undefined
    return (provider.type && (providerTypeLabels as Record<string, string>)[provider.type]) || provider.name || undefined
  }
}

/** Whether the answer check's steps are this line's: its own role, or none (runs before it had one). */
function isAnswerCheck(step: AgentRunStep): boolean {
  return step?.type === 'verify' && (!step.role || step.role.key === 'answer_check')
}

/**
 * The answer check a line per checker: "Answer check · DeepSeek", on its
 * model, with its calls, tokens and cost. `roleCosts.answer_check` is one
 * sum for the whole panel, so a check by three checkers on three vendors
 * read as a single row. Returns the lines and what they account for; the
 * rest (steps recorded before checkers carried their spend) stays on the
 * "Answer check" line, so the table still adds up to the run's cost.
 */
export function checkerCosts(
  run: AgentRun,
  providerLabel: ProviderLabel = noLabel,
): { lines: Record<string, CostLine>; costs: Record<string, number>; tokens: number; steps: number } {
  const lines: Record<string, CostLine> = {}
  let costs: Record<string, number> = {}
  let tokens = 0
  let steps = 0
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    if (!isAnswerCheck(step)) continue
    const checkers = checkersWithSpend(step)
    if (checkers.length === 0) continue
    steps++
    for (const c of checkers) {
      const model = checkerModel(c)
      const who = checkerName(c, providerLabel)
      // Two reviewers on one model are two lines when the panel names them apart.
      const named = who && who === c.checker?.trim() && !UNNAMED_CHECKER.test(who) ? `:${who}` : ''
      const key = `answer_check:${c.providerId ?? ''}:${model ?? c.checker ?? ''}${named}`
      const line: CostLine = lines[key] ?? {
        name: who ? `Answer check · ${who}` : 'Answer check',
        purpose: 'checker',
        calls: 0,
        cost: 0,
        costs: {},
        tokens: 0,
        ...(model ? { model } : {}),
      }
      const spent = costsOf(c)
      const used = tokenCount(c.tokens as RoleCost['tokens'])
      line.calls += 1
      line.costs = addCosts(line.costs, spent)
      line.cost = line.costs.USD ?? 0
      line.tokens = tokenCount(line.tokens) + used
      lines[key] = line
      costs = addCosts(costs, spent)
      tokens += used
    }
  }
  return { lines, costs, tokens, steps }
}

/** The run's role lines with the answer check split per checker; what the checkers do not account for stays on "Answer check". */
function splitAnswerCheck(run: AgentRun, own: Record<string, RoleCost>, providerLabel: ProviderLabel): Record<string, CostLine> {
  const total = own.answer_check
  const split = checkerCosts(run, providerLabel)
  if (!total || Object.keys(split.lines).length === 0) return own
  const { answer_check: _whole, ...rest } = own
  const left = remainder(costsOf(total), split.costs)
  const out: Record<string, CostLine> = { ...rest, ...split.lines }
  if (Object.keys(left).length > 0) {
    out.answer_check = {
      ...total,
      calls: Math.max(0, (total.calls ?? 0) - split.steps),
      cost: left.USD ?? 0,
      costs: left,
      tokens: Math.max(0, tokenCount(total.tokens) - split.tokens),
    }
  }
  return out
}

/**
 * The models each role's steps ran on, by role key: the Main row of "Cost
 * by role" named no model while every checker row did (run f818950d), as
 * the run's cost line for a role does not carry one.
 */
export function roleModels(run: Pick<AgentRun, 'steps'>): Record<string, string> {
  const seen: Record<string, string[]> = {}
  for (const step of Array.isArray(run.steps) ? run.steps : []) {
    const key = step?.role?.key
    const model = key ? stepModel(step) : undefined
    if (!key || !model) continue
    const list = (seen[key] ??= [])
    if (!list.includes(model)) list.push(model)
  }
  return Object.fromEntries(Object.entries(seen).map(([key, models]) => [key, models.join(', ')]))
}

/** Columns a phone leaves out so Role, Calls and Cost fit without scrolling (run f818950d hid Cost off screen). */
const WIDE_ONLY = 'hidden sm:table-cell'

/** The role column, pinned while the rest of the row scrolls on a narrow screen; long names wrap. */
const ROLE_CELL = 'sticky left-0 z-10 max-w-[45vw] sm:max-w-none'

/**
 * The run's cost split by role, from `run.metadata.roleCosts`, the answer
 * check and specialists included. Nothing for runs without it. `collapsed`
 * puts it in a closed section under the steps of an opened run, the run's
 * total beside its title: the run view leads with what the run found, and
 * the cost table stood between the input and the answer.
 */
export function RoleCostTable({ run, collapsed = false }: { run: AgentRun; collapsed?: boolean }) {
  const roleCosts = run.metadata?.roleCosts as Record<string, RoleCost> | undefined
  const strategy = run.metadata?.strategy as AutonomousStrategyKey | undefined
  // The providers are read only for a run whose checkers carry their own spend: a line names its vendor.
  const perChecker = Array.isArray(run.steps) && run.steps.some((s) => isAnswerCheck(s) && checkersWithSpend(s).length > 0)
  const providerLabel = useProviderLabel(perChecker)
  if (!roleCosts || typeof roleCosts !== 'object') return null
  const checks = unchargedChecks(run, roleCosts)
  const own: Record<string, RoleCost> = checks ? { ...roleCosts, answer_check: checks } : roleCosts
  const lines = splitAnswerCheck(run, own, providerLabel)
  const all: Record<string, CostLine> = { ...lines, ...specialistCosts(run, own) }
  // What the run cost beyond its rows, so the rows add up to the run's total.
  const other = unaccountedCost(run, all)
  if (other) all.other = other
  const rows = Object.entries<CostLine>(all).sort(([, a], [, b]) => (b?.cost || 0) - (a?.cost || 0))
  if (rows.length === 0) return null
  // A purpose that only repeats the name is not shown; with none left, neither is the column.
  const purposes = rows.map(([key, line]) => purposeBesideName(line?.purpose ?? '', line?.name || key))
  const showPurpose = purposes.some(Boolean)
  const models = roleModels(run)
  // Collapsed, the section's own title says it: the heading stays for screen readers only.
  const headingClass = collapsed ? 'sr-only' : 'mb-2 text-sm font-medium'
  const table = (
    <div data-testid="role-costs" className="min-w-0 max-w-full">
      <h4 className={headingClass}>
        Cost by role
        {strategy && (
          <span className="ml-2 text-xs font-normal text-muted-foreground" data-testid="run-strategy">
            {STRATEGY_LABELS[strategy] ?? strategy}
          </span>
        )}
      </h4>
      {/* On a phone the columns scroll under the pinned role, so Cost is never cut off (the analytics tables do the same). */}
      <div className="max-w-full overflow-x-auto rounded border bg-card" data-testid="role-costs-scroll">
        <table className="w-full text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              <th className={cn('px-2 py-1.5 text-left font-medium', ROLE_CELL, 'bg-card')}>Role</th>
              {showPurpose && <th className={cn('whitespace-nowrap px-2 py-1.5 text-left font-medium', WIDE_ONLY)}>Purpose</th>}
              <th className="whitespace-nowrap px-2 py-1.5 text-right font-medium">Calls</th>
              <th className={cn('whitespace-nowrap px-2 py-1.5 text-right font-medium', WIDE_ONLY)}>Tokens</th>
              <th className="whitespace-nowrap px-2 py-1.5 text-right font-medium">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([key, line], i) => {
              // A checker line names its model; any other role, the model its steps ran on.
              const model = line?.model || models[key]
              return (
              <tr key={key} className="border-b last:border-0" data-testid={`role-cost-${key}`}>
                <td className={cn('px-2 py-1.5 font-medium', ROLE_CELL, 'bg-card')}>
                  {line?.name || key}
                  {model && <span className="block font-mono font-normal text-muted-foreground sm:ml-1.5 sm:inline" data-testid="role-cost-model">{model}</span>}
                </td>
                {showPurpose && <td className={cn('whitespace-nowrap px-2 py-1.5', WIDE_ONLY)}>{purposes[i]}</td>}
                <td className="whitespace-nowrap px-2 py-1.5 text-right">{key === 'other' ? '--' : line?.calls ?? 0}</td>
                <td className={cn('whitespace-nowrap px-2 py-1.5 text-right', WIDE_ONLY)}>{line?.tokens === undefined ? '--' : tokenCount(line.tokens).toLocaleString()}</td>
                <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono" title={costsTitle(line?.costs, line?.cost)}>{formatCosts(line?.costs, line?.cost)}</td>
              </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
  if (!collapsed) return table
  const summary = [strategy ? STRATEGY_LABELS[strategy] ?? strategy : null, `${pluralized(rows.length, 'role')}, ${formatCosts(run.costs, run.totalCost)} in all`]
    .filter(Boolean)
    .join(' · ')
  return (
    <Disclosure title="Cost by role" summary={summary} keepMounted testId="role-costs-section" className="text-sm">
      {table}
    </Disclosure>
  )
}