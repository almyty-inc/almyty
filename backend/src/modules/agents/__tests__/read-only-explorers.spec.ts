import { AgentRuntimeBuilders } from '../agent-runtime-builders';
import { AgentBuiltInToolsHelper } from '../agent-builtin-tools.helper';
import { isReadOnlyRun, isReadOnlyTool, readOnlyAgent, readOnlyBuiltInRefusal, readOnlyTools } from '../read-only-run';

/**
 * Explorers only read (read-only-run.ts). In a trial an explorer was handed
 * "Fix issue #7 and open a pull request" with a hosted shell, and pushed a
 * branch and opened the PR itself. An explorer's run now holds only tools
 * whose side-effect class is read, no shell (the runner has no read-only
 * mode), and no built-in but wait.
 */

const tool = (name: string, extra: Record<string, any> = {}) => ({ id: name, name, ...extra }) as any;

const getIssue = tool('github.get_issue', { sideEffect: 'read' });
const createPr = tool('github.create_pull_request', { sideEffect: 'write' });
const deleteBranch = tool('github.delete_branch', { sideEffect: 'destructive' });
const shell = tool('env.northwind-shop.shell.exec', { sideEffect: 'write', runnerConfig: { method: 'shell.exec', runnerName: 'northwind-shop' } });
const info = tool('env.northwind-shop.runner.info', { sideEffect: 'write', runnerConfig: { method: 'runner.info' } });
const unclassifiedGet = tool('weather.get', { httpConfig: { method: 'GET' } });
const unclassifiedPost = tool('orders.create', { httpConfig: { method: 'POST' } });
const overriddenRead = tool('script.lookup', { sideEffect: 'read', sideEffectSource: 'override', executionMethod: 'javascript' });

describe('which tools an explorer holds', () => {
  it('keeps only read-class tools and the runner methods that only report', () => {
    expect(readOnlyTools([getIssue, createPr, deleteBranch, shell, info, unclassifiedGet, unclassifiedPost, overriddenRead]).map((t) => t.name)).toEqual([
      'github.get_issue',
      'env.northwind-shop.runner.info',
      'weather.get',
      'script.lookup',
    ]);
  });

  it('never hands an explorer a shell, whatever its class says', () => {
    expect(isReadOnlyTool({ ...shell, sideEffect: 'read' })).toBe(false);
  });

  it('knows a read-only run by its metadata', () => {
    expect(isReadOnlyRun({ metadata: { actAs: 'explorer_1', readOnly: true } } as any)).toBe(true);
    expect(isReadOnlyRun({ metadata: { actAs: 'explorer_1' } } as any)).toBe(false);
    expect(isReadOnlyRun({ metadata: null } as any)).toBe(false);
  });
});

describe('the agent an explorer sees', () => {
  const agent: any = {
    id: 'a-1',
    agentConfig: { canCreateAgents: true, canCallAgents: true, callableAgentIds: ['b'], toolMode: 'code', pinnedToolIds: ['x'], environmentId: 'env-1' },
    memoryConfig: { enabled: true, scope: 'agent' },
    modelConfig: {},
  };

  it('has no memory, agents or code mode, keeps the rest, and leaves the agent alone', () => {
    const view = readOnlyAgent(agent);
    expect(view.agentConfig).toMatchObject({ readOnly: true, canCreateAgents: false, canCallAgents: false, callableAgentIds: [], toolMode: 'direct', environmentId: 'env-1' });
    expect(view.memoryConfig).toMatchObject({ enabled: false, scope: 'agent' });
    expect(agent.agentConfig.canCreateAgents).toBe(true);
    expect(agent.memoryConfig.enabled).toBe(true);
  });

  it('offers no built-in but wait to the model', () => {
    const builders = new AgentRuntimeBuilders({} as any, {} as any);
    const names = (a: any) => builders.buildToolDefinitions([getIssue], a).map((d) => d.name);
    expect(names(agent)).toEqual(expect.arrayContaining(['ask_user', 'request_approval', 'store_memory', 'create_agent', 'invoke_agent']));
    expect(names(readOnlyAgent(agent))).toEqual(['github_get_issue', 'wait']);
  });
});

describe('a built-in an explorer names anyway', () => {
  const run: any = { id: 'r', metadata: { readOnly: true }, status: 'running' };

  it('is refused, except wait', async () => {
    expect(readOnlyBuiltInRefusal(run, 'ask_user')).toMatch(/not available while exploring/);
    expect(readOnlyBuiltInRefusal(run, 'invoke_agent')).toMatch(/not available while exploring/);
    expect(readOnlyBuiltInRefusal(run, 'wait')).toBeNull();
    expect(readOnlyBuiltInRefusal({ metadata: {} } as any, 'ask_user')).toBeNull();

    const helper = new AgentBuiltInToolsHelper({} as any, {} as any, {} as any, {} as any);
    const out = await helper.executeBuiltInTool('ask_user', { question: 'Which branch?' }, run, { agentConfig: {} } as any);
    expect(out).toEqual({ result: null, error: expect.stringMatching(/not available while exploring/) });
    expect(run.status).toBe('running');
  });
});
