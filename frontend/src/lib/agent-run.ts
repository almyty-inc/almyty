import { agentsApi } from '@/lib/api'

/**
 * Run an agent and hand back the run once it has settled.
 *
 * `POST /agents/:id/invoke` answers a workflow agent with the finished
 * execution, but an autonomous agent with the run it has just STARTED
 * (`status: 'running'`, `output: null`): the loop goes on in the
 * background. A caller that shows the answer has to wait for it, or it
 * shows a running run as if it were the result. This polls the run until
 * it finishes, fails, or stops to wait for someone.
 */

/** Statuses a run does not leave on its own. */
const SETTLED = new Set(['completed', 'failed', 'cancelled', 'timeout', 'waiting_input', 'waiting_approval'])

/**
 * A sleeping run wakes by itself. A short sleep is part of the run: the
 * run waits a few seconds at a time for its hosted machine to start, or
 * the model asked to wait a moment. Try it waits through those. A sleep
 * longer than this is the run's own business, and the wait stops there.
 */
export const SHORT_SLEEP_MS = 5 * 60 * 1000

/**
 * How long Try it and the Run panel wait for a run by default: the
 * operator's ceiling on a run's duration (RUN_LIMIT_MAX_DURATION_MS, an
 * hour unless set). The backend ends every run within its run limits (15
 * minutes unless the agent or organization says otherwise), so a run
 * settles before this; it is a backstop. Five minutes was shorter than a
 * run may take: real coding assistants on a runner took six, and Try it
 * said "The run is still going." for good while the answer arrived on
 * the Runs tab.
 */
export const SETTLE_TIMEOUT_MS = 60 * 60 * 1000

/** After the first minute, poll this often: a long run needs no request a second. */
export const SLOW_INTERVAL_MS = 5000

/** Polls in a row that may fail before the wait gives up with the error. */
export const MAX_FAILED_POLLS = 3

export interface SettleOptions {
  /** Between polls in the first minute; SLOW_INTERVAL_MS after it. */
  intervalMs?: number
  /** Give up and return the run as it stands after this long. */
  timeoutMs?: number
  /** Test seam. */
  wait?: (ms: number) => Promise<void>
  /** Called once the run is started, before waiting for it: refetch what lists it. */
  onStarted?: (run: unknown) => void
  /** Where the run is started from, for the run page's "Started from" (`try_it`). */
  source?: string
  /** Files sent with the input: ids from filesApi.upload. */
  attachments?: string[]
}

type Run = { id?: string; mode?: string; status?: string; output?: unknown; error?: string | null; nextWakeAt?: string | null }

/** A run that will not move again without someone, or not soon. */
function isSettled(run: Run): boolean {
  if (run.status === 'sleeping') {
    const wakeAt = run.nextWakeAt ? Date.parse(run.nextWakeAt) : NaN
    return !(Number.isFinite(wakeAt) && wakeAt - Date.now() <= SHORT_SLEEP_MS)
  }
  return SETTLED.has(String(run.status))
}

function isStartedAutonomousRun(result: unknown): result is Run & { id: string } {
  const run = result as Run | null
  return !!run && typeof run.id === 'string' && run.mode === 'autonomous' && !isSettled(run)
}

export async function invokeAndSettle(agentId: string, input: unknown, options: SettleOptions = {}): Promise<any> {
  const metadata = options.source ? { source: options.source } : undefined
  const first = options.attachments?.length
    ? await agentsApi.invoke(agentId, input, undefined, metadata, options.attachments)
    : await agentsApi.invoke(agentId, input, undefined, metadata)
  // The run exists now: the header's count and the Runs tab can list it while it goes.
  options.onStarted?.(first)
  if (!isStartedAutonomousRun(first)) return first
  return settle(agentId, first, options)
}

/**
 * Answer a run that waits for someone (the model asked a question) and
 * hand back the run once it has settled again. The answer goes through
 * the same endpoint as every other answer to a waiting run
 * (`POST /agents/:id/runs/:runId/input`), which resumes the run.
 */
export async function answerAndSettle(agentId: string, runId: string, answer: string, options: SettleOptions = {}): Promise<any> {
  const resumed = ((await agentsApi.sendRunInput(agentId, runId, answer)) as Run | null) ?? { id: runId, mode: 'autonomous', status: 'running' }
  return settle(agentId, { ...resumed, id: runId }, options)
}

async function settle(agentId: string, first: Run & { id: string }, options: SettleOptions): Promise<Run> {
  const { intervalMs = 1000, timeoutMs = SETTLE_TIMEOUT_MS, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = options
  let run: Run = first
  const started = Date.now()
  const deadline = started + timeoutMs
  // A long run is polled hundreds of times; one failed poll (a restart, a
  // dropped connection) is not the run failing. Several in a row are.
  let failedPolls = 0
  while (!isSettled(run) && Date.now() < deadline) {
    await wait(Date.now() - started < 60_000 ? intervalMs : Math.max(intervalMs, SLOW_INTERVAL_MS))
    try {
      run = (await agentsApi.getRun(agentId, first.id)) as Run
      failedPolls = 0
    } catch (err) {
      failedPolls += 1
      if (failedPolls >= MAX_FAILED_POLLS) throw err
    }
  }
  return run
}

/** How often the agent's runs list is read again while a run in it is going, or while the Runs tab is open. */
export const RUNS_LIST_POLL_MS = 5000

/**
 * The runs list's refetch interval. A run started from Try it, a schedule,
 * a channel or the API is added to the list only when it is read again,
 * and nothing read it again until the run had finished: the Runs tab said
 * "No runs yet" for the whole of a running run. While the tab is open the
 * list is read every few seconds, and so is a list holding a run still going.
 */
export function runsListPollInterval(runs: Array<{ status?: string }>, runsTabOpen: boolean): number | false {
  const going = runs.some((r) => r.status === 'pending' || r.status === 'running')
  return going || runsTabOpen ? RUNS_LIST_POLL_MS : false
}

/** Run statuses that are over: every other status is a run still going (running, sleeping, waiting for a person, queued). */
const FINISHED = new Set(['completed', 'failed', 'cancelled', 'timeout'])

/** How often the agent header's numbers are read again while a run is going. */
export const AGENT_STATS_ACTIVE_POLL_MS = 10_000
/** How often they are read for an always-on agent with nothing going: a wake can start a run at any time. */
export const AGENT_STATS_ALWAYS_ON_POLL_MS = 30_000

/**
 * The agent query's refetch interval. While a run is going the header is
 * read again, so it counts the run and then its end. A run nobody started
 * from the page (a push wake, the timer, a channel message) was never
 * picked up: the header read "Total runs 0" through the whole of it, and
 * through its wait for an approval. An always-on agent is therefore read
 * again now and then even with nothing going.
 */
export function agentStatsPollInterval(agent: { runStats?: { active?: number } | null; alwaysOn?: { enabled?: boolean } | null } | undefined): number | false {
  if ((agent?.runStats?.active ?? 0) > 0) return AGENT_STATS_ACTIVE_POLL_MS
  return agent?.alwaysOn?.enabled ? AGENT_STATS_ALWAYS_ON_POLL_MS : false
}

/**
 * Whether the runs list holds a run still going that the header does not
 * count yet (`runStats.active`): a wake started it after the agent was
 * read. The page then reads the agent again. A run started for another of
 * the agent's runs (an explorer, `parentRunId`) is left out: the header
 * does not count those (agent-run-stats.ts).
 */
export function runStatsBehind(
  agent: { runStats?: { active?: number } | null } | undefined,
  runs: Array<{ status?: string; parentRunId?: string | null }>,
): boolean {
  if (!agent) return false
  const going = runs.filter((r) => r.status && !FINISHED.has(r.status) && !r.parentRunId).length
  return going > (agent.runStats?.active ?? 0)
}

/** "Waiting for your approval: 3 changes." from a run that waits in Approvals, or the plain line when it carries none. */
export function waitingLine(run: { error?: string | null } | null | undefined): string {
  const said = typeof run?.error === 'string' ? run.error.trim() : ''
  return said.startsWith('Waiting for your approval') ? said : 'Waiting for your approval.'
}

/**
 * What the model asked, on a run that waits for someone: the question its
 * ask_user call put on the step that stopped the run. Null when the run
 * is not waiting for input or the step carries no question.
 */
export function pendingQuestion(run: any): string | null {
  if (run?.status !== 'waiting_input') return null
  const steps: any[] = Array.isArray(run?.steps) ? run.steps : []
  for (let i = steps.length - 1; i >= 0; i--) {
    const out = steps[i]?.output
    if (out && typeof out === 'object' && out.status === 'waiting_input') {
      return typeof out.question === 'string' && out.question.trim() ? out.question.trim() : null
    }
  }
  return null
}

/** What to show for a settled run: its answer, the question it waits on, or why there is none. */
export function runOutcome(run: any): { output?: string; error?: string; question?: string } {
  if (run?.status && run.status !== 'completed') {
    if (run.status === 'waiting_approval') {
      return { error: `${waitingLine(run)} Open Approvals to decide; the run carries on once you do.` }
    }
    if (run.status === 'waiting_input') {
      // The model asked something: that is its message, and it waits on the answer.
      return { question: pendingQuestion(run) ?? 'The agent is waiting for your answer.' }
    }
    if (run.status === 'sleeping') {
      return { error: 'The run is sleeping and carries on by itself. Its answer will be on the Runs tab.' }
    }
    return { error: run.error || `The run ${run.status === 'running' ? 'is still going' : 'did not finish'}.` }
  }
  const output = run?.output ?? run
  return { output: typeof output === 'string' ? output : JSON.stringify(output, null, 2) }
}
