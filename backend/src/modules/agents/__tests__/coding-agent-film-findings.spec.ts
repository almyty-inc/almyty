jest.mock('../../llm-providers/providers/safe-request', () => ({
  ...jest.requireActual('../../llm-providers/providers/safe-request'),
  callLlmProviderHttpStream: jest.fn(),
}));

import { AgentRunStatus } from '../../../entities/agent-run.entity';
import { anthropicText, anthropicTool, runAgent } from './autonomous-harness';
import { explorerCapReached, explorerToolCap } from '../read-only-run';
import { settleMachineWait, startMachineWait } from '../machine-wait';
import { runStepCount, withStepCount } from '../run-step-count';
import { teamOf } from '../autonomous-team';
import { agentModelsProblems } from '../autonomous-models';

/**
 * Found filming a coding agent on staging (2026-12-23, org Northwind AI):
 *  - an explorer told "at most 8 tool calls" made 12;
 *  - a cold hosted workspace listed a "sleeping" step per retry and left
 *    the run's Duration at 58s against 88 s of wall time;
 *  - the CLI and the API said 10 steps where the run page said 21.
 */
const MODEL = 'claude-sonnet-5';

describe("an explorer's tool-call cap", () => {
  const explorerRun = (cap: number) => ({ metadata: { readOnly: true, toolCallCap: cap } });

  it('is read only off a read-only run with a whole positive cap', () => {
    expect(explorerToolCap({ metadata: { readOnly: true, toolCallCap: 8 } } as any)).toBe(8);
    expect(explorerToolCap({ metadata: { toolCallCap: 8 } } as any)).toBeNull();
    expect(explorerToolCap({ metadata: { readOnly: true, toolCallCap: 0 } } as any)).toBeNull();
    expect(explorerCapReached({ metadata: { readOnly: true, toolCallCap: 2 }, toolCallCount: 2 } as any)).toBe(true);
    expect(explorerCapReached({ metadata: { readOnly: true, toolCallCap: 2 }, toolCallCount: 1 } as any)).toBe(false);
  });

  it('takes the tools away at the cap, so the explorer reports what it found instead of failing', async () => {
    const result = await runAgent({
      models: null,
      run: explorerRun(2),
      streams: {
        [MODEL]: [
          anthropicTool(MODEL, 'crm_lookup', { account: '1' }, 100, 10),
          anthropicTool(MODEL, 'crm_lookup', { account: '2' }, 110, 10),
          anthropicText(MODEL, 120, ['Order 4411 ships Monday.'], 8),
        ],
      },
    });
    const run = result.runRepository.row('run-1')!;
    expect(run.status).toBe(AgentRunStatus.COMPLETED);
    expect(run.output).toBe('Order 4411 ships Monday.');
    expect(run.toolCallCount).toBe(2);
    // The third call was asked with no tools, and told why.
    expect(result.bodies[0].body.tools?.length).toBeGreaterThan(0);
    expect(result.bodies[2].body.tools ?? []).toEqual([]);
    expect(JSON.stringify(result.bodies[2].body)).toContain('You have used all 2 of your tool calls');
  });

  it('refuses a call past the cap without making it, and the run still ends with a report', async () => {
    const executeTool = jest.fn(async () => ({ success: true, data: { eta: 'Monday' }, executionTime: 3 }));
    const result = await runAgent({
      models: null,
      run: explorerRun(1),
      executeTool,
      streams: {
        [MODEL]: [
          anthropicTool(MODEL, 'crm_lookup', { account: '1' }, 100, 10),
          // Tools withheld, it calls one anyway.
          anthropicTool(MODEL, 'crm_lookup', { account: '2' }, 110, 10),
          anthropicText(MODEL, 120, ['It ships Monday.'], 8),
        ],
      },
    });
    const run = result.runRepository.row('run-1')!;
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(run.status).toBe(AgentRunStatus.COMPLETED);
    const refused = run.steps.find((s: any) => s.output?.status === 'tool_call_cap');
    expect(refused).toMatchObject({ type: 'tool_call', error: expect.stringContaining('used all 1 of your tool calls') });
  });

  it('defaults to 8 on an explore-extract-patch team, and can be set from 1 to 50', () => {
    const roles = [
      { key: 'main', name: 'Main', purpose: 'main', kind: 'model', providerId: 'p', model: 'm' },
      { key: 'e1', name: 'E1', purpose: 'explorer', kind: 'model', providerId: 'p', model: 'm' },
      { key: 's', name: 'S', purpose: 'summariser', kind: 'model', providerId: 'p', model: 'm' },
      { key: 'c', name: 'C', purpose: 'checker', kind: 'model', providerId: 'p', model: 'm' },
    ];
    const agent = (extra: Record<string, unknown> = {}) => ({ models: { strategy: 'explore_extract_patch', roles, ...extra }, modelConfig: { providerId: 'p', model: 'm' } }) as any;
    expect(teamOf(agent()).explorerToolCalls).toBe(8);
    expect(teamOf(agent({ explorerToolCalls: 3 })).explorerToolCalls).toBe(3);
    expect(teamOf({ models: null, modelConfig: { providerId: 'p', model: 'm' } } as any).explorerToolCalls).toBeUndefined();
    expect(agentModelsProblems({ strategy: 'explore_extract_patch', roles, explorerToolCalls: 0 })).toContain('models.explorerToolCalls must be a whole number from 1 to 50');
    expect(agentModelsProblems({ strategy: 'explore_extract_patch', roles, explorerToolCalls: 12 }).join()).not.toContain('explorerToolCalls');
  });
});

describe('a run waiting for its hosted machine', () => {
  const waking = () => ({
    success: false,
    error: 'workspace_waking: The machine for this environment is starting; try the call again shortly.',
    executionTime: 2,
    cached: false,
    rateLimited: false,
    retryCount: 0,
    metadata: { runnerErrorCode: 'workspace_waking', retryAfterMs: 3_000, retryable: true },
  });
  const ran = () => ({ success: true, data: { stdout: 'README.md\n' }, executionTime: 4, cached: false, rateLimited: false, retryCount: 0 });

  it('lists one sleeping step for the whole wake, counts the wait in its duration, and says why it sleeps', async () => {
    const executeTool = jest.fn();
    for (let i = 0; i < 4; i++) executeTool.mockResolvedValueOnce(waking());
    executeTool.mockResolvedValueOnce(ran());
    const sleeps: Array<Record<string, any>> = [];
    const result = await runAgent({
      models: null,
      executeTool,
      sleeps,
      streams: { [MODEL]: [anthropicTool(MODEL, 'crm_lookup', { account: '4411' }, 120, 20), anthropicText(MODEL, 180, ['The repository has a README.'], 12)] },
    });
    expect(result.events.find((e) => e.type === 'step.completed' && e.data.status === 'sleeping')?.data).toMatchObject({ reason: 'machine' });
    let waitedMs = 0;
    // Ten seconds asleep between each look at the machine.
    let offset = 0;
    const realNow = Date.now.bind(Date);
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + offset);
    try {
      for (let i = 0; i < 10 && result.runRepository.row('run-1')!.workingMemory.wakingToolCalls; i++) {
        offset += 10_000;
        waitedMs += 10_000;
        await result.drive();
      }
    } finally {
      clock.mockRestore();
    }
    const run = result.runRepository.row('run-1')!;
    expect(run.status).toBe(AgentRunStatus.COMPLETED);
    const sleeping = run.steps.filter((s: any) => s.output?.status === 'sleeping' && s.type === 'tool_call');
    expect(sleeping).toHaveLength(1);
    expect(sleeping[0].output).toMatchObject({ machine: true, tries: 3 });
    expect(run.metadata.machineWaitMs).toBeGreaterThanOrEqual(waitedMs);
    expect(run.metadata.machineSleepSince).toBeUndefined();
    expect(run.executionTime).toBeGreaterThanOrEqual(waitedMs);
  });

  it('adds the time asleep once, and nothing when it did not sleep for the machine', () => {
    const run: any = { metadata: {}, executionTime: 1_000 };
    expect(settleMachineWait(run, 5_000)).toBe(0);
    startMachineWait(run, 10_000);
    expect(settleMachineWait(run, 40_000)).toBe(30_000);
    expect(settleMachineWait(run, 90_000)).toBe(0);
    expect(run).toMatchObject({ executionTime: 31_000, metadata: { machineWaitMs: 30_000 } });
  });
});

describe('a run’s step count', () => {
  it('is its step list, as the run page counts it, not the turn counter', () => {
    const run: any = { currentStep: 10, steps: Array.from({ length: 21 }, () => ({ type: 'tool_call' })) };
    expect(runStepCount(run)).toBe(21);
    expect(withStepCount(run).stepCount).toBe(21);
    expect(runStepCount({ currentStep: 4 } as any)).toBe(4);
  });
});
