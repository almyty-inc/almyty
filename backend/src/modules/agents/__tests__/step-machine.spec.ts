import { readFileSync } from 'fs';
import { join } from 'path';

import { stepMachine } from '../step-machine';
import { environmentNameOf } from '../../tools/tool-executor.service';

/**
 * The run view of a hosted-environment trial (2026-12-22) did not say
 * which machine ran a call, nor that the run first waited for it to
 * start. A tool call on a hosted environment now carries the machine on
 * its step, and how long the machine took to start when it had to.
 */
const machine = { environmentId: 'env-1', environment: 'box', hostedRunnerId: 'hr-1', workspaceId: 'ws-1' };

describe('the machine on a run step', () => {
  it('takes the machine from the tool result', () => {
    expect(stepMachine({ metadata: { machine } })).toEqual({ machine });
  });

  it('adds the cold start of a call that waited for its machine', () => {
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now);
    expect(stepMachine({ metadata: { machine } }, now - 42_000)).toEqual({ machine: { ...machine, coldStartMs: 42_000 } });
    jest.restoreAllMocks();
  });

  it('is nothing for a tool that did not run on a hosted machine', () => {
    expect(stepMachine({ metadata: { cost: 0.01 } })).toEqual({});
    expect(stepMachine(undefined)).toEqual({});
  });

  it('names the environment of its own tools', () => {
    expect(environmentNameOf('env.web-app.shell.exec')).toBe('web-app');
    expect(environmentNameOf('runner.laptop.shell.exec')).toBeNull();
    expect(environmentNameOf('github_create_issue')).toBeNull();
  });

  it('is wired: the executor reports the machine and both step paths record it', () => {
    const executor = readFileSync(join(__dirname, '..', '..', 'tools', 'tool-executor.service.ts'), 'utf8');
    expect(executor).toContain('machine = { environmentId, environment: environmentNameOf(tool.name), hostedRunnerId: target.hostedRunnerId, workspaceId: target.workspaceId };');
    expect(executor.match(/\.\.\.\(machine \? \{ metadata: \{ machine \} \} : \{\}\)/g)).toHaveLength(2);
    const processor = readFileSync(join(__dirname, '..', 'agent-step-processor.ts'), 'utf8');
    expect(processor).toContain('...stepMachine(toolResult),');
    expect(processor).toContain('...stepMachine(result, call.wakingSince),');
    expect(processor).toContain('wakingSince: Date.now(), ...(busy ? { busy } : {}) });');
  });
});
