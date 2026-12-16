/**
 * The step a hand-off to another agent (a specialist) leaves on a run:
 * who was asked, the run that started for it, what it answered and what
 * it spent. The run view names the specialist from it, links the child
 * run and gives the specialist a line in "Cost by role", so the lines add
 * up to the run's cost (the child's spend is already in the run's total).
 */
import { In, Repository } from 'typeorm';
import { AgentRun } from '../../entities/agent-run.entity';
import { Agent } from '../../entities/agent.entity';
import { costsOf, usdOf } from '../../common/money';

type Step = AgentRun['steps'][number];

export function subAgentStep(o: {
  agentId: string;
  agentName?: string;
  childRunId?: string;
  input: unknown;
  output: unknown;
  error?: string;
  /** The child run as it ended, for its spend. */
  child?: Partial<Pick<AgentRun, 'totalCost' | 'costs'>> | null;
  startedAt: number;
}): Step {
  const costs = costsOf(o.child as any);
  return {
    type: 'sub_agent_call',
    input: {
      agentId: o.agentId,
      ...(o.agentName ? { agentName: o.agentName } : {}),
      ...(o.childRunId ? { childRunId: o.childRunId } : {}),
      input: o.input,
    },
    output: o.output,
    duration: Date.now() - o.startedAt,
    timestamp: new Date().toISOString(),
    error: o.error,
    ...(Object.keys(costs).length ? { cost: usdOf(costs), costs } : {}),
  };
}

function unlinked(step: Step): boolean {
  if (step?.type !== 'sub_agent_call' || !step.input || typeof step.input !== 'object') return false;
  return typeof step.input.agentId === 'string' && (!step.input.childRunId || !step.input.agentName);
}

/**
 * Runs recorded before a specialist's step carried its name and run:
 * each such step gets them from the child runs (`parentRunId`), matched
 * to the steps in order per specialist, and the agent's name. A step with
 * no spend of its own takes its child's. Only what is served changes; the
 * stored rows stay as they are.
 */
export async function linkSubAgentSteps<T extends Pick<AgentRun, 'id' | 'organizationId'> & { steps?: AgentRun['steps'] }>(
  runs: T[],
  repos: { runs: Repository<AgentRun>; agents: Repository<Agent> },
): Promise<T[]> {
  const needing = runs.filter((r) => Array.isArray(r.steps) && r.steps.some(unlinked));
  if (needing.length === 0) return runs;
  const orgId = needing[0].organizationId;
  const children = await repos.runs.find({
    where: { parentRunId: In(needing.map((r) => r.id)), organizationId: orgId },
    select: { id: true, parentRunId: true, agentId: true, createdAt: true, totalCost: true, costs: true },
    order: { createdAt: 'ASC' },
  });
  const agentIds = new Set<string>();
  for (const r of needing) for (const s of r.steps!) if (unlinked(s)) agentIds.add(s.input.agentId);
  const agents = agentIds.size
    ? await repos.agents.find({ where: { id: In([...agentIds]), organizationId: orgId }, select: { id: true, name: true } })
    : [];
  const names = new Map(agents.map((a) => [a.id, a.name]));
  for (const run of needing) {
    // The child runs of this run, per specialist, oldest first: the order its steps asked them in.
    const queue = new Map<string, AgentRun[]>();
    for (const c of children.filter((c) => c.parentRunId === run.id)) {
      queue.set(c.agentId, [...(queue.get(c.agentId) ?? []), c]);
    }
    // A step that already names its run has taken that child.
    for (const s of run.steps!) {
      if (s?.type !== 'sub_agent_call' || typeof s.input?.childRunId !== 'string') continue;
      const list = queue.get(s.input.agentId);
      if (list) queue.set(s.input.agentId, list.filter((c) => c.id !== s.input.childRunId));
    }
    run.steps = run.steps!.map((s) => {
      if (!unlinked(s)) return s;
      const input = { ...s.input };
      let next: Step = { ...s, input };
      if (!input.agentName && names.has(input.agentId)) input.agentName = names.get(input.agentId);
      if (!input.childRunId) {
        const child = queue.get(input.agentId)?.shift();
        if (child) {
          input.childRunId = child.id;
          const costs = costsOf(child);
          if (next.cost === undefined && next.costs === undefined && Object.keys(costs).length) {
            next = { ...next, cost: usdOf(costs), costs };
          }
        }
      }
      return next;
    });
  }
  return runs;
}
