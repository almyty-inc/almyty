import { AgentRunStatus } from '../../../entities/agent-run.entity';
import { BUILT_IN_TOOLS } from '../agent-runtime.service';
import { anthropicText, mainModelConfig, runAgent } from './autonomous-harness';

jest.mock('../../llm-providers/providers/safe-request', () => ({
  ...jest.requireActual('../../llm-providers/providers/safe-request'),
  callLlmProviderHttpStream: jest.fn(),
}));

/**
 * The tool count a model-call step records is the agent's own tools. The
 * built-ins every agent is given (wait, ask_user, request_approval and,
 * with memory on, store_memory and recall_memory) still reach the model,
 * but the run view read "5 tools available" of a companion agent with no
 * tools at all.
 */
const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model', providerId: 'p-strong', model: 'claude-sonnet-5' } as const;
const single = { strategy: 'single', roles: [MAIN] } as any;
const memoryAccounts = () => ({ put: jest.fn(async () => ({ id: 'mem-1' })), search: jest.fn(async () => []) });

async function modelStep(agent: Record<string, any>) {
  const seen = await runAgent({
    models: single,
    modelConfig: mainModelConfig,
    streams: { 'claude-sonnet-5': [anthropicText('claude-sonnet-5', 100, ['Hello.'], 4)] },
    agent,
    memoryAccounts: memoryAccounts(),
  });
  expect(seen.run.status).toBe(AgentRunStatus.COMPLETED);
  const step = seen.run.steps.find((st: any) => st.type === 'llm_call') as any;
  const offered = (seen.bodies[0].body.tools ?? []).map((t: any) => t.name);
  return { step, offered };
}

describe('the tool count a model-call step records', () => {
  it('an agent with no tools and memory on records none, though the model was given the built-ins', async () => {
    const { step, offered } = await modelStep({ toolIds: [], memoryConfig: { enabled: true } });
    expect(offered).toEqual(
      expect.arrayContaining([
        BUILT_IN_TOOLS.wait.name,
        BUILT_IN_TOOLS.ask_user.name,
        BUILT_IN_TOOLS.request_approval.name,
        BUILT_IN_TOOLS.store_memory.name,
        BUILT_IN_TOOLS.recall_memory.name,
      ]),
    );
    expect(step.input.toolCount).toBe(0);
  });

  it('an agent with one tool records one', async () => {
    const { step, offered } = await modelStep({ toolIds: ['tool-crm'], memoryConfig: { enabled: true } });
    expect(offered).toContain('crm_lookup');
    expect(step.input.toolCount).toBe(1);
  });
});
