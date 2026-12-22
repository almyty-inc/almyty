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

import { Badge } from '@/components/ui/badge'
import { PURPOSE_LABELS, STRATEGY_LABELS } from '@/components/agents/builder/agent-models'
import type { AgentRun, AgentRunStep } from '@/types'
import type { AutonomousStrategyKey, RoleCost, RolePurpose } from '@/types/agent-models'
import type { RouteAttribution } from '@/types/models'
import { RoutingAttribution } from './routing-attribution'
import { pluralized } from '@/lib/utils'
import { addCosts, costsOf, costsTitle, formatCosts } from '@/lib/format'

function purposeLabel(purpose: string): string {
  if (purpose === 'specialist') return 'Specialist'
  // A coding CLI's model calls on a hosted machine (backend agents/machine-spend.ts).
  if (purpose === 'machine') return 'Hosted machine'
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
      const who = typeof input.teammate === 'string' ? input.teammate : 'a teammate'
      return `Handed work to ${who}${out.preview ? ` — ${truncate(out.preview)}` : ''}`
    }
    default:
      return null
  }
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
export type CostLine = Omit<RoleCost, 'tokens'> & { tokens?: RoleCost['tokens'] }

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

/** The run's cost split by role, from `run.metadata.roleCosts`, the answer check and specialists included. Nothing for runs without it. */
export function RoleCostTable({ run }: { run: AgentRun }) {
  const roleCosts = run.metadata?.roleCosts as Record<string, RoleCost> | undefined
  const strategy = run.metadata?.strategy as AutonomousStrategyKey | undefined
  if (!roleCosts || typeof roleCosts !== 'object') return null
  const checks = unchargedChecks(run, roleCosts)
  const own: Record<string, RoleCost> = checks ? { ...roleCosts, answer_check: checks } : roleCosts
  const rows = Object.entries<CostLine>({ ...own, ...specialistCosts(run, own) }).sort(([, a], [, b]) => (b?.cost || 0) - (a?.cost || 0))
  if (rows.length === 0) return null
  return (
    <div data-testid="role-costs">
      <h4 className="mb-2 text-sm font-medium">
        Cost by role
        {strategy && (
          <span className="ml-2 text-xs font-normal text-muted-foreground" data-testid="run-strategy">
            {STRATEGY_LABELS[strategy] ?? strategy}
          </span>
        )}
      </h4>
      <div className="overflow-x-auto rounded border bg-background dark:bg-muted/40">
        <table className="w-full text-xs">
          <thead className="text-muted-foreground">
            <tr className="border-b">
              <th className="px-2 py-1.5 text-left font-medium">Role</th>
              <th className="px-2 py-1.5 text-left font-medium">Purpose</th>
              <th className="px-2 py-1.5 text-right font-medium">Calls</th>
              <th className="px-2 py-1.5 text-right font-medium">Tokens</th>
              <th className="px-2 py-1.5 text-right font-medium">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([key, line]) => (
              <tr key={key} className="border-b last:border-0" data-testid={`role-cost-${key}`}>
                <td className="px-2 py-1.5 font-medium">{line?.name || key}</td>
                <td className="px-2 py-1.5">{purposeBesideName(line?.purpose ?? '', line?.name || key)}</td>
                <td className="px-2 py-1.5 text-right">{line?.calls ?? 0}</td>
                <td className="px-2 py-1.5 text-right">{line?.tokens === undefined ? '--' : tokenCount(line.tokens).toLocaleString()}</td>
                <td className="px-2 py-1.5 text-right font-mono" title={costsTitle(line?.costs, line?.cost)}>{formatCosts(line?.costs, line?.cost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
