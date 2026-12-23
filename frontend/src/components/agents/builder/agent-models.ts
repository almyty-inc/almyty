/**
 * The rules for an autonomous agent's models, as the builder applies them.
 *
 * The backend (backend/src/modules/agents/autonomous-models.ts) refuses a
 * save that breaks these with a 400. The page checks the same rules first,
 * so Save is blocked with the fix in words before the request, not after.
 * `__tests__/agent-models-source-guard.test.ts` compares the strategy list
 * and the slot table here against the backend file, so the page cannot
 * offer a strategy the engine does not run, or miss one it does.
 */
import type {
  AgentModelRole,
  AgentModels,
  AutonomousStrategyKey,
  RolePurpose,
} from '@/types/agent-models'
import { pluralize, pluralized } from '@/lib/utils'

export const AUTONOMOUS_STRATEGY_KEYS: readonly AutonomousStrategyKey[] = [
  'single',
  'cascade',
  'best_of_n',
  'panel',
  'explore_extract_patch',
]

export const ROLE_PURPOSES: readonly RolePurpose[] = [
  'main',
  'drafter',
  'checker',
  'panelist',
  'judge',
  'explorer',
  'summariser',
  'teammate',
]

export const BEST_OF_N_DEFAULT = 3
export const BEST_OF_N_MIN = 2
export const BEST_OF_N_MAX = 5

/** Only these purposes may be filled by another agent; every other is a model. */
export const AGENT_ALLOWED_PURPOSES: readonly RolePurpose[] = ['panelist', 'teammate']

/** Purposes an agent may have more than one of. */
const MULTIPLE: ReadonlySet<RolePurpose> = new Set<RolePurpose>(['panelist', 'explorer', 'teammate'])

/** The slots a strategy needs, as purpose -> minimum count. */
export const STRATEGY_SLOTS: Record<AutonomousStrategyKey, Partial<Record<RolePurpose, number>>> = {
  single: { main: 1 },
  cascade: { main: 1, drafter: 1, checker: 1 },
  best_of_n: { main: 1, checker: 1 },
  panel: { main: 1, panelist: 2 },
  explore_extract_patch: { main: 1, explorer: 1, summariser: 1, checker: 1 },
}

/** Purposes a strategy reads beyond its required slots. */
export const STRATEGY_OPTIONAL: Record<AutonomousStrategyKey, RolePurpose[]> = {
  single: [],
  cascade: [],
  best_of_n: [],
  panel: ['judge'],
  explore_extract_patch: [],
}

export const STRATEGY_LABELS: Record<AutonomousStrategyKey, string> = {
  single: 'Single',
  cascade: 'Cascade',
  best_of_n: 'Best of N',
  panel: 'Panel',
  explore_extract_patch: 'Explore, extract, patch',
}

/** What the engine does, one short plain sentence each. Accurate, not aspirational. */
export const STRATEGY_DESCRIPTIONS: Record<AutonomousStrategyKey, string> = {
  single: 'One model does everything.',
  cascade: 'A cheaper model answers first and a checker double-checks it. The main model steps in only when the check fails.',
  best_of_n: 'The main model writes several answers and the checker picks the best.',
  panel: 'Other models or agents answer too, and a judge writes one answer from all of them. Without a judge, the main model does.',
  explore_extract_patch: 'Helpers look around first and their findings are summed up. The main model works from that, and a checker checks the answer.',
}

/** One slot a work mode shows under the dropdown: a purpose, how many, whether it may stay empty. */
export interface SlotSpec {
  purpose: RolePurpose
  /** Roles of this purpose the mode needs (0 for an optional one). */
  min: number
  /** Whether a person can add more than one (panelists, explorers). */
  many: boolean
  optional: boolean
}

const one = (purpose: RolePurpose): SlotSpec => ({ purpose, min: 1, many: false, optional: false })

/**
 * The slots each work mode fills, in the order the work flows. The mode
 * decides the slots: choosing Cascade shows a drafter, a checker and the
 * main model, and nothing else. Checked against STRATEGY_SLOTS and
 * STRATEGY_OPTIONAL (the engine's) by the source guard.
 */
export const WORK_MODE_SLOTS: Record<AutonomousStrategyKey, SlotSpec[]> = {
  single: [one('main')],
  cascade: [one('drafter'), one('checker'), one('main')],
  best_of_n: [one('main'), one('checker')],
  panel: [one('main'), { purpose: 'panelist', min: 2, many: true, optional: false }, { purpose: 'judge', min: 0, many: false, optional: true }],
  explore_extract_patch: [{ purpose: 'explorer', min: 1, many: true, optional: false }, one('summariser'), one('main'), one('checker')],
}

/**
 * The agent switched to `strategy`: every slot the mode needs gets a role
 * (with no model yet, so the page asks for one), and a role the agent
 * already has for a purpose is kept. Roles of other purposes stay in the
 * draft, so switching back restores them; a save leaves them out
 * (modelsPayload).
 */
export function withWorkMode(models: AgentModels, strategy: AutonomousStrategyKey): AgentModels {
  let roles = models.roles
  for (const slot of WORK_MODE_SLOTS[strategy]) {
    const have = roles.filter((r) => r.purpose === slot.purpose).length
    for (let i = have; i < slot.min; i++) roles = [...roles, newRole(roles, slot.purpose)]
  }
  const next: AgentModels = { ...models, strategy, roles }
  if (strategy === 'best_of_n' && next.candidates === undefined) next.candidates = BEST_OF_N_DEFAULT
  return next
}

/**
 * Agent teammates, which the Capabilities section now lists as agents it
 * may call, taken out of the models: the ids go to agentConfig.callableAgentIds.
 * Model teammates stay under the work mode.
 */
export function splitAgentTeammates(models: AgentModels): { models: AgentModels; agentIds: string[] } {
  const agentIds: string[] = []
  const roles = models.roles.filter((r) => {
    if (r.purpose === 'teammate' && r.kind === 'agent') {
      if (r.agentId) agentIds.push(r.agentId)
      return false
    }
    return true
  })
  return { models: { ...models, roles }, agentIds }
}

export const PURPOSE_LABELS: Record<RolePurpose, string> = {
  main: 'Main',
  drafter: 'Drafter',
  checker: 'Checker',
  panelist: 'Panelist',
  judge: 'Judge',
  explorer: 'Explorer',
  summariser: 'Summariser',
  teammate: 'Teammate',
}

export const PURPOSE_DESCRIPTIONS: Record<RolePurpose, string> = {
  main: 'Does the work and writes the answer.',
  drafter: 'A cheaper model that answers first.',
  checker: 'Double-checks an answer, or picks the best one.',
  panelist: 'Answers the same question too.',
  judge: 'Writes one answer from what the panel said. Without a judge, the main model does.',
  explorer: 'Looks around with the tools first.',
  summariser: 'Sums up what the explorers found.',
  teammate: 'The main model can hand it work.',
}
/** "a drafter", "an explorer". */
function withArticle(purpose: RolePurpose): string {
  return /^[aeiou]/.test(purpose) ? `an ${purpose}` : `a ${purpose}`
}

function joinAnd(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`
}

/** What is missing for a strategy, as purpose -> how many more roles it needs. */
export function missingSlotCounts(models: Pick<AgentModels, 'strategy' | 'roles'>): Array<{ purpose: RolePurpose; missing: number }> {
  const slots = STRATEGY_SLOTS[models.strategy] ?? {}
  const out: Array<{ purpose: RolePurpose; missing: number }> = []
  for (const [purpose, min] of Object.entries(slots) as Array<[RolePurpose, number]>) {
    const have = models.roles.filter((r) => r.purpose === purpose).length
    if (have < min) out.push({ purpose, missing: min - have })
  }
  return out
}

/** What is missing, in words: "a drafter and a checker", or null when nothing is. */
function missingSlotsWords(models: Pick<AgentModels, 'strategy' | 'roles'>): string | null {
  const missing = missingSlotCounts(models)
  if (missing.length === 0) return null
  const parts = missing.map(({ purpose, missing: n }) => {
    const min = STRATEGY_SLOTS[models.strategy][purpose] ?? 1
    if (min === 1) return withArticle(purpose)
    const have = min - n
    return have === 0 ? pluralized(min, purpose) : `${n} more ${pluralize(n, purpose)}`
  })
  return joinAnd(parts)
}

/** "Cascade needs a drafter and a checker", or null when nothing is missing. */
export function missingSlotsSentence(models: Pick<AgentModels, 'strategy' | 'roles'>): string | null {
  const words = missingSlotsWords(models)
  return words ? `${STRATEGY_LABELS[models.strategy]} needs ${words}` : null
}

/** Purposes the chosen strategy reads. Teammates are read by every strategy. */
export function usedPurposes(strategy: AutonomousStrategyKey): Set<RolePurpose> {
  return new Set<RolePurpose>([
    ...(Object.keys(STRATEGY_SLOTS[strategy] ?? {}) as RolePurpose[]),
    ...(STRATEGY_OPTIONAL[strategy] ?? []),
    'teammate',
  ])
}

export function roleIsUsed(strategy: AutonomousStrategyKey, role: Pick<AgentModelRole, 'purpose'>): boolean {
  return usedPurposes(strategy).has(role.purpose)
}

export function canBeAgent(purpose: RolePurpose): boolean {
  return AGENT_ALLOWED_PURPOSES.includes(purpose)
}

/**
 * A key no other role has: the purpose itself for a one-of purpose,
 * `panelist_1`, `panelist_2`... for the rest.
 */
export function nextRoleKey(roles: Pick<AgentModelRole, 'key'>[], purpose: RolePurpose): string {
  const taken = new Set(roles.map((r) => r.key))
  if (!MULTIPLE.has(purpose) && !taken.has(purpose)) return purpose
  for (let i = 1; ; i++) {
    const key = `${purpose}_${i}`
    if (!taken.has(key)) return key
  }
}

/** "Main", "Drafter", "Panelist 2": what a new role of this purpose is called. */
export function defaultRoleName(roles: Pick<AgentModelRole, 'purpose'>[], purpose: RolePurpose): string {
  if (!MULTIPLE.has(purpose)) return PURPOSE_LABELS[purpose]
  const n = roles.filter((r) => r.purpose === purpose).length + 1
  return `${PURPOSE_LABELS[purpose]} ${n}`
}

export function newRole(roles: AgentModelRole[], purpose: RolePurpose): AgentModelRole {
  return {
    key: nextRoleKey(roles, purpose),
    name: defaultRoleName(roles, purpose),
    purpose,
    kind: 'model',
  }
}

/** A brand-new autonomous agent: one main role, no model yet, Single. */
export function newAgentModels(): AgentModels {
  return { strategy: 'single', roles: [{ key: 'main', name: 'Main', purpose: 'main', kind: 'model' }] }
}

const MAIN_ROLE_FIELDS = ['providerId', 'model', 'routing', 'temperature', 'maxTokens'] as const
const TEAMMATE_FIELDS = ['providerId', 'model', 'routing', 'temperature', 'maxTokens', 'instructions'] as const

/**
 * An agent's collaboration participants and judge, as teammate roles, the
 * way the AgentModels migration turns them into roles. The page no longer
 * edits collaboration and a save clears it, so anything still in it has to
 * show up here or it would be lost on the next save. Nothing is dropped: a
 * participant missing its model or agent shows up as a role that asks for
 * one, and Save waits until it has one.
 */
function teammatesFromCollaboration(collaboration: unknown, taken: Set<string>): AgentModelRole[] {
  if (!collaboration || typeof collaboration !== 'object') return []
  const c = collaboration as { participants?: unknown; judge?: unknown }
  const members: Array<{ elem: Record<string, any>; judge: boolean }> = []
  if (Array.isArray(c.participants)) {
    for (const p of c.participants) if (p && typeof p === 'object') members.push({ elem: p as Record<string, any>, judge: false })
  }
  if (c.judge && typeof c.judge === 'object') members.push({ elem: c.judge as Record<string, any>, judge: true })

  const out: AgentModelRole[] = []
  let n = 0
  for (const { elem, judge } of members) {
    n += 1
    let key = `teammate_${n}`
    for (let i = n; taken.has(key); i++) key = `teammate_${i + 1}`
    taken.add(key)
    const role = typeof elem.role === 'string' && elem.role.trim() ? elem.role.trim() : judge ? 'Judge' : `Teammate ${n}`
    if (elem.kind === 'agent') {
      out.push({ key, name: role, purpose: 'teammate', kind: 'agent', ...(elem.agentId ? { agentId: elem.agentId } : {}) })
      continue
    }
    const teammate: AgentModelRole = { key, name: role, purpose: 'teammate', kind: 'model' }
    for (const f of TEAMMATE_FIELDS) {
      if (elem[f] !== undefined && elem[f] !== null && elem[f] !== '') (teammate as any)[f] = elem[f]
    }
    out.push(teammate)
  }
  return out
}

/**
 * What the page edits for an agent: its models, or, for an agent saved
 * before models existed, a Single strategy on its modelConfig. Either way
 * any collaboration participants and judge it still has come along as
 * teammates.
 */
export function modelsFromAgent(agent: { models?: AgentModels | null; modelConfig?: Record<string, any> | null; collaboration?: unknown }): AgentModels {
  let base: AgentModels
  if (agent.models && Array.isArray(agent.models.roles)) {
    base = {
      strategy: agent.models.strategy,
      roles: agent.models.roles.map((r) => ({ ...r })),
      ...(agent.models.candidates !== undefined && agent.models.candidates !== null
        ? { candidates: agent.models.candidates }
        : {}),
    }
  } else {
    const main: AgentModelRole = { key: 'main', name: 'Main', purpose: 'main', kind: 'model' }
    const config = agent.modelConfig
    if (config) {
      for (const f of MAIN_ROLE_FIELDS) {
        if (config[f] !== undefined && config[f] !== null && config[f] !== '') (main as any)[f] = config[f]
      }
    }
    base = { strategy: 'single', roles: [main] }
  }
  const teammates = teammatesFromCollaboration(agent.collaboration, new Set(base.roles.map((r) => r.key)))
  return teammates.length ? { ...base, roles: [...base.roles, ...teammates] } : base
}

function hasProvider(role: AgentModelRole): boolean {
  return typeof role.providerId === 'string' && role.providerId.trim() !== ''
}

/**
 * The roles the work mode uses: what the page shows and what a save sends.
 * A role of another mode's slot stays in the draft (switching back brings
 * it back) and is left out here; so is an agent teammate, which the
 * Capabilities section lists as an agent it may call.
 */
export function rolesInUse(models: Pick<AgentModels, 'strategy' | 'roles'>): AgentModelRole[] {
  const used = usedPurposes(models.strategy)
  return models.roles.filter((r) => used.has(r.purpose) && !(r.purpose === 'teammate' && r.kind === 'agent'))
}

/**
 * The shape the backend stores: only the roles the work mode uses, fields
 * that do not apply to a role's kind dropped, empty ones left out, and
 * `candidates` only for Best of N.
 */
export function modelsPayload(models: AgentModels): AgentModels {
  const roles = rolesInUse(models).map((r) => {
    const out: AgentModelRole = { key: r.key, name: r.name.trim(), purpose: r.purpose, kind: r.kind }
    if (r.kind === 'agent') {
      if (r.agentId) out.agentId = r.agentId
    } else if (r.routing) {
      out.routing = r.routing
    } else {
      if (hasProvider(r)) out.providerId = r.providerId
      if (r.model) out.model = r.model
    }
    if (r.kind === 'model') {
      if (typeof r.temperature === 'number' && !Number.isNaN(r.temperature)) out.temperature = r.temperature
      if (typeof r.maxTokens === 'number' && !Number.isNaN(r.maxTokens)) out.maxTokens = r.maxTokens
    }
    if (r.instructions && r.instructions.trim()) out.instructions = r.instructions
    return out
  })
  const payload: AgentModels = { strategy: models.strategy, roles }
  if (models.strategy === 'best_of_n') payload.candidates = models.candidates ?? BEST_OF_N_DEFAULT
  return payload
}

/**
 * Everything that would stop the save, one sentence each, in the words a
 * person needs to fix it. Empty means the backend will accept the models.
 */
export function modelsProblems(draft: AgentModels): string[] {
  // Only what a save would send: a role of another mode's slot is not.
  const models: AgentModels = { ...draft, roles: rolesInUse(draft) }
  const problems: string[] = []
  const label = (r: AgentModelRole) => (r.name.trim() ? r.name.trim() : PURPOSE_LABELS[r.purpose])

  if (!models.roles.some((r) => r.purpose === 'main')) {
    problems.push('Choose a main role: it runs the loop')
  }

  for (const r of models.roles) {
    if (!r.name.trim()) problems.push(`Name the ${r.purpose} role`)
    if (r.kind === 'agent') {
      if (!canBeAgent(r.purpose)) {
        problems.push(`${label(r)} is another agent, and a ${r.purpose} has to be a model: only panelists and teammates can be agents`)
      } else if (!r.agentId) {
        problems.push(`${label(r)}: choose the agent`)
      }
    } else {
      if (!hasProvider(r) && !r.routing) {
        problems.push(`${label(r)}: pick a model, or route it by policy`)
      }
      if (r.temperature !== undefined && r.temperature !== null && (Number.isNaN(r.temperature) || r.temperature < 0 || r.temperature > 2)) {
        problems.push(`${label(r)}: temperature must be a number from 0 to 2`)
      }
      if (r.maxTokens !== undefined && r.maxTokens !== null && (!Number.isInteger(r.maxTokens) || r.maxTokens < 1)) {
        problems.push(`${label(r)}: max tokens must be a positive whole number`)
      }
    }
  }

  for (const purpose of ROLE_PURPOSES) {
    if (MULTIPLE.has(purpose)) continue
    const n = models.roles.filter((r) => r.purpose === purpose).length
    if (n > 1) problems.push(`There are ${pluralized(n, `${purpose} role`)}; there can be one`)
  }

  const keys = new Set<string>()
  for (const r of models.roles) {
    if (keys.has(r.key)) problems.push(`Two roles share the key "${r.key}"`)
    keys.add(r.key)
  }

  if (models.strategy === 'best_of_n' && models.candidates !== undefined) {
    const n = models.candidates
    if (!Number.isInteger(n) || n < BEST_OF_N_MIN || n > BEST_OF_N_MAX) {
      problems.push(`Best of N takes ${BEST_OF_N_MIN} to ${pluralized(BEST_OF_N_MAX, 'candidate')}`)
    }
  }

  // A missing main is already said above, in the words that fix it.
  const missing = missingSlotsSentence({
    strategy: models.strategy,
    roles: models.roles.some((r) => r.purpose === 'main') ? models.roles : [...models.roles, { purpose: 'main' } as AgentModelRole],
  })
  if (missing) problems.push(missing)

  return problems
}

/** Runner methods an explorer's run holds (backend agents/read-only-run.ts): the reporting ones, and a shell limited to read commands. */
const EXPLORER_RUNNER_METHODS: ReadonlySet<string> = new Set(['runner.info', 'agent.list', 'shell.exec'])

/**
 * Why the explorers would have nothing to look with, or null. Explorers get
 * only the agent's tools that read, a runner's reporting methods and its
 * shell limited to read commands (backend read-only-run.ts,
 * explorersWithoutReadTools, which the save response repeats).
 */
export function explorersWithoutReadTools(
  models: Pick<AgentModels, 'strategy' | 'roles'>,
  tools: Array<{ sideEffect?: string | null; runnerConfig?: { method?: string | null } | null }>,
): string | null {
  if (models.strategy !== 'explore_extract_patch') return null
  if (!models.roles.some((r) => r.purpose === 'explorer')) return null
  const readable = tools.some((t) => (t.runnerConfig?.method ? EXPLORER_RUNNER_METHODS.has(t.runnerConfig.method) : t.sideEffect === 'read'))
  if (readable) return null
  return 'The explorers have no tools they can read with: explorers only get tools that read (lookups, a runner shell limited to read commands). Add one under Capabilities, or they report nothing and the run still pays for them.'
}
