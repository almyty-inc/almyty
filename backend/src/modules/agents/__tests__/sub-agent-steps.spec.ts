import { AgentRun, AgentRunStatus } from '../../../entities/agent-run.entity';
import { Agent } from '../../../entities/agent.entity';
import { fakeRepository } from '../../../test/fake-repository';
import { linkSubAgentSteps, subAgentStep } from '../sub-agent-steps';
import { anthropicText, anthropicTool, mainModelConfig, runAgent } from './autonomous-harness';

jest.mock('../../llm-providers/providers/safe-request', () => ({
  ...jest.requireActual('../../llm-providers/providers/safe-request'),
  callLlmProviderHttpStream: jest.fn(),
}));

/**
 * A step that hands work to a specialist names it, links the run it
 * started and carries what that run spent: the run view showed a bare
 * "sub_agent_call", and "Cost by role" left the specialists' spend out.
 */

const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model', providerId: 'p-strong', model: 'claude-sonnet-5' } as const;
const single = { strategy: 'single', roles: [MAIN] } as any;
const other = (id: string, name: string) => ({ id, name, organizationId: 'org-1', status: 'active', isTemporary: false, visibility: 'org', createdBy: 'u-2' });

describe("a specialist's step", () => {
  it('names the specialist, links its run and carries its spend', async () => {
    const seen = await runAgent({
      models: single,
      modelConfig: mainModelConfig,
      agent: { agentConfig: { canCallAgents: true, callableAgentIds: ['agent-deps'] } },
      otherAgents: [other('agent-deps', 'Dependency Check')],
      specialists: { 'agent-deps': { output: 'All dependencies current.', costs: { USD: 0.031 } } },
      streams: {
        'claude-sonnet-5': [
          anthropicTool('claude-sonnet-5', 'call_agent_Dependency_Check', { input: 'check deps' }, 90, 10),
          anthropicText('claude-sonnet-5', 120, ['Ready to release.'], 4),
        ],
      },
    });
    expect(seen.run.status).toBe(AgentRunStatus.COMPLETED);
    const step = seen.run.steps.find((s: any) => s.type === 'sub_agent_call') as any;
    const child = await seen.runRepository.findOne({ where: { parentRunId: 'run-1' } });
    expect(child).toBeTruthy();
    expect(step.input).toEqual({ agentId: 'agent-deps', agentName: 'Dependency Check', childRunId: child!.id, input: 'check deps' });
    expect(step.output).toBe('All dependencies current.');
    expect(step.costs).toEqual({ USD: 0.031 });
    expect(step.cost).toBe(0.031);
    // The child's spend is in the run's total once, not twice.
    expect(seen.run.costs?.USD).toBeGreaterThanOrEqual(0.031);
    expect(seen.run.costs?.USD).toBeLessThan(0.062);
  });

  it('a call that failed before a run started has no run and no spend', () => {
    const step = subAgentStep({ agentId: 'a', agentName: 'A', input: 'x', output: undefined, error: 'Sub-agent call failed: no', startedAt: Date.now() });
    expect(step.input).toEqual({ agentId: 'a', agentName: 'A', input: 'x' });
    expect(step.cost).toBeUndefined();
    expect(step.costs).toBeUndefined();
  });

  // An autonomous agent calling a workflow agent used to fail with "Agent
  // is not in autonomous mode": the call went to startRun, which only
  // runs autonomous agents.
  it('calls a workflow agent on the workflow engine, with its answer and spend', async () => {
    const calls: any[] = [];
    const seen = await runAgent({
      models: single,
      modelConfig: mainModelConfig,
      agent: { agentConfig: { canCallAgents: true, callableAgentIds: ['agent-flow'] } },
      otherAgents: [{ ...other('agent-flow', 'Second Look'), mode: 'workflow' }],
      workflows: { 'agent-flow': { status: 'completed', output: { claude: 'Do not sign.', gpt: 'Ask for a DPA.' }, costs: { USD: 0.038 }, calls } },
      streams: {
        'claude-sonnet-5': [
          anthropicTool('claude-sonnet-5', 'call_agent_Second_Look', { input: 'Review this contract' }, 90, 10),
          anthropicText('claude-sonnet-5', 120, ['Both say do not sign.'], 4),
        ],
      },
    });
    expect(seen.run.status).toBe(AgentRunStatus.COMPLETED);
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe('Review this contract');
    expect(calls[0].options.parentRunId).toBe('run-1');
    // No child run: a workflow is not an autonomous run.
    expect(await seen.runRepository.findOne({ where: { parentRunId: 'run-1' } })).toBeFalsy();
    const step = seen.run.steps.find((s: any) => s.type === 'sub_agent_call') as any;
    expect(step.input).toEqual({ agentId: 'agent-flow', agentName: 'Second Look', input: 'Review this contract' });
    expect(step.output).toEqual({ claude: 'Do not sign.', gpt: 'Ask for a DPA.' });
    expect(step.error).toBeUndefined();
    expect(step.costs).toEqual({ USD: 0.038 });
    expect(seen.run.costs?.USD).toBeGreaterThanOrEqual(0.038);
  });

  it('a workflow agent that does not complete is a failed call the model is told about', async () => {
    const seen = await runAgent({
      models: single,
      modelConfig: mainModelConfig,
      agent: { agentConfig: { canCallAgents: true, callableAgentIds: ['agent-flow'] } },
      otherAgents: [{ ...other('agent-flow', 'Second Look'), mode: 'workflow' }],
      workflows: { 'agent-flow': { status: 'failed', error: 'model refused', costs: { USD: 0.01 } } },
      streams: {
        'claude-sonnet-5': [
          anthropicTool('claude-sonnet-5', 'call_agent_Second_Look', { input: 'Review' }, 90, 10),
          anthropicText('claude-sonnet-5', 120, ['It failed.'], 4),
        ],
      },
    });
    const step = seen.run.steps.find((s: any) => s.type === 'sub_agent_call') as any;
    expect(step.error).toBe('Sub-agent execution failed: model refused');
    expect(step.costs).toEqual({ USD: 0.01 });
  });
});

describe('linkSubAgentSteps (runs recorded before steps named their run)', () => {
  const step = (agentId: string, extra: Record<string, any> = {}) => ({ type: 'sub_agent_call', input: { agentId, input: 'go', ...extra }, timestamp: 't' });

  function repos() {
    const runs = fakeRepository<AgentRun>({
      make: () => new AgentRun(),
      seed: [
        { id: 'c-1', parentRunId: 'lead', organizationId: 'org-1', agentId: 'deps', createdAt: new Date('2026-12-01T10:00:00Z'), totalCost: 0.02, costs: { USD: 0.02 } },
        { id: 'c-2', parentRunId: 'lead', organizationId: 'org-1', agentId: 'watch', createdAt: new Date('2026-12-01T10:01:00Z'), totalCost: 0.042, costs: { USD: 0.042 } },
        { id: 'c-3', parentRunId: 'lead', organizationId: 'org-1', agentId: 'deps', createdAt: new Date('2026-12-01T10:02:00Z'), totalCost: 0, costs: {} },
        // Another organization's run under the same parent id is never read.
        { id: 'c-x', parentRunId: 'lead', organizationId: 'org-2', agentId: 'deps', createdAt: new Date('2026-12-01T09:00:00Z'), totalCost: 9, costs: { USD: 9 } },
      ] as any,
    });
    const agents = fakeRepository<Agent>({
      make: () => new Agent(),
      seed: [
        { id: 'deps', name: 'Dependency Check', organizationId: 'org-1' },
        { id: 'watch', name: 'Release Watcher', organizationId: 'org-1' },
      ] as any,
    });
    return { runs: runs as any, agents: agents as any };
  }

  it('matches each step to its child run in order, per specialist, with name and spend', async () => {
    const lead = { id: 'lead', organizationId: 'org-1', steps: [step('deps'), step('watch'), step('deps')] } as any;
    const [out] = await linkSubAgentSteps([lead], repos());
    expect(out.steps.map((s: any) => [s.input.agentName, s.input.childRunId, s.costs])).toEqual([
      ['Dependency Check', 'c-1', { USD: 0.02 }],
      ['Release Watcher', 'c-2', { USD: 0.042 }],
      ['Dependency Check', 'c-3', undefined],
    ]);
  });

  it('leaves linked steps and runs without specialists as they are', async () => {
    const linked = { id: 'lead', organizationId: 'org-1', steps: [step('deps', { agentName: 'Dependency Check', childRunId: 'c-1' }), step('deps')] } as any;
    const plain = { id: 'p', organizationId: 'org-1', steps: [{ type: 'llm_call', timestamp: 't' }] } as any;
    const [a, b] = await linkSubAgentSteps([linked, plain], repos());
    // The second deps step takes the next child, not the one the first already names.
    expect(a.steps[1].input.childRunId).toBe('c-3');
    expect(a.steps[0]).toEqual(linked.steps[0]);
    expect(b).toBe(plain);
  });
});
