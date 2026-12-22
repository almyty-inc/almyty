import { AgentRuntimeBuilders } from '../agent-runtime-builders';
import { AgentBuiltInToolsHelper } from '../agent-builtin-tools.helper';
import { explorersWithoutReadTools, isReadOnlyRun, isReadOnlyTool, readOnlyAgent, readOnlyBuiltInRefusal, readOnlyTools } from '../read-only-run';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Explorers only read (read-only-run.ts). In a trial an explorer was handed
 * "Fix issue #7 and open a pull request" with a hosted shell, and pushed a
 * branch and opened the PR itself. An explorer's run now holds only tools
 * whose side-effect class is read, a runner shell behind the read-only
 * command policy (runner/read-only-shell.ts, checked before dispatch), and
 * no built-in but wait. A later trial left a shell-only coding agent's
 * explorers with nothing but wait; the guarded shell is what they read with.
 */

const tool = (name: string, extra: Record<string, any> = {}) => ({ id: name, name, ...extra }) as any;

const getIssue = tool('github.get_issue', { sideEffect: 'read' });
const createPr = tool('github.create_pull_request', { sideEffect: 'write' });
const deleteBranch = tool('github.delete_branch', { sideEffect: 'destructive' });
const shell = tool('env.northwind-shop.shell.exec', { sideEffect: 'write', description: 'Execute a one-shot shell command.', runnerConfig: { method: 'shell.exec', runnerName: 'northwind-shop' } });
const spawn = tool('env.northwind-shop.process.spawn', { sideEffect: 'write', runnerConfig: { method: 'process.spawn' } });
const info = tool('env.northwind-shop.runner.info', { sideEffect: 'write', runnerConfig: { method: 'runner.info' } });
const unclassifiedGet = tool('weather.get', { httpConfig: { method: 'GET' } });
const unclassifiedPost = tool('orders.create', { httpConfig: { method: 'POST' } });
const overriddenRead = tool('script.lookup', { sideEffect: 'read', sideEffectSource: 'override', executionMethod: 'javascript' });

describe('which tools an explorer holds', () => {
  it('keeps read-class tools, the runner methods that only report, and a guarded shell', () => {
    expect(readOnlyTools([getIssue, createPr, deleteBranch, shell, spawn, info, unclassifiedGet, unclassifiedPost, overriddenRead]).map((t) => t.name)).toEqual([
      'github.get_issue',
      'env.northwind-shop.shell.exec',
      'env.northwind-shop.runner.info',
      'weather.get',
      'script.lookup',
    ]);
  });

  it('tells the model the shell only runs read commands, on a copy', () => {
    const [held] = readOnlyTools([shell]);
    expect(held).not.toBe(shell);
    expect(held.description).toMatch(/^Execute a one-shot shell command\.\n\nWhile exploring this shell only runs read commands\. Explorers can only read: ls, cat/);
    expect(shell.description).toBe('Execute a one-shot shell command.');
  });

  it('never hands an explorer another runner method, whatever its class says', () => {
    expect(isReadOnlyTool({ ...spawn, sideEffect: 'read' })).toBe(false);
  });

  it('sends every call of a read-only run as readOnly, so the executor applies the command policy', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    const calls = source.match(/toolExecutorService\.executeTool\(/g) ?? [];
    const marked = source.match(/\.\.\.\(isReadOnlyRun\(run\) \? \{ readOnly: true \} : \{\}\)/g) ?? [];
    expect(calls.length).toBeGreaterThan(0);
    expect(marked.length).toBe(calls.length);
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

describe('an agent whose explorers would have nothing to read with', () => {
  const eep = (roles: string[]) => ({ models: { strategy: 'explore_extract_patch', roles: roles.map((purpose) => ({ purpose })) } });

  it('is warned about when no tool reads', () => {
    expect(explorersWithoutReadTools(eep(['main', 'explorer', 'summariser', 'checker']), [createPr, spawn])).toMatch(/explorers have no tools they can read with/);
    expect(explorersWithoutReadTools(eep(['main', 'explorer']), [])).toMatch(/explorers have no tools/);
  });

  it('is fine with a read tool or a shell, and without explorers', () => {
    expect(explorersWithoutReadTools(eep(['main', 'explorer']), [shell])).toBeNull();
    expect(explorersWithoutReadTools(eep(['main', 'explorer']), [createPr, getIssue])).toBeNull();
    expect(explorersWithoutReadTools(eep(['main', 'summariser']), [createPr])).toBeNull();
    expect(explorersWithoutReadTools({ models: { strategy: 'cascade', roles: [{ purpose: 'explorer' }] } }, [])).toBeNull();
    expect(explorersWithoutReadTools({ models: null }, [])).toBeNull();
  });
});
