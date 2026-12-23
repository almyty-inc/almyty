import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AgentRunStatus } from '../../../entities/agent-run.entity';
import { anthropicText, anthropicTool, mainModelConfig, runAgent } from './autonomous-harness';
import { ClientToolsService } from '../client-tools.service';
import { childClientTools, clientToolDefinitions, editorContextNote, isClientToolCall, normalizeClientTools, workspaceOf } from '../client-tools';
import { serveRunFromLog } from '../run-log-source';

jest.mock('../../llm-providers/providers/safe-request', () => ({
  ...jest.requireActual('../../llm-providers/providers/safe-request'),
  callLlmProviderHttpStream: jest.fn(),
}));

/**
 * Client tools: an agent run whose caller (the ACP server, in the user's
 * editor) declared tools it runs itself. The real step processor offers
 * them, pauses the run when the model calls one, and the outcome the
 * caller hands back (ClientToolsService) is the call's result: the run
 * resumes and the model reads it.
 */

const MAIN = { key: 'main', name: 'Main', purpose: 'main', kind: 'model', providerId: 'p-strong', model: 'claude-sonnet-5' } as const;
const single = { strategy: 'single', roles: [MAIN] } as any;
const last = <T>(list: T[]): T => list[list.length - 1];
const READ = {
  name: 'editor_read_file',
  description: "Read a text file in the user's workspace",
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

/** The runtime surface ClientToolsService uses, over the harness's tables. */
function runtimeOver(seen: Awaited<ReturnType<typeof runAgent>>) {
  return {
    runRepository: seen.runRepository,
    messageRepository: seen.messageRepository,
    queueResume: jest.fn(async () => undefined),
    emitEvent: jest.fn(),
    getRun: jest.fn(async (id: string, organizationId: string, agentId?: string) => {
      const row = await seen.runRepository.findOne({ where: { id } });
      if (!row || row.organizationId !== organizationId || (agentId && row.agentId !== agentId)) throw new NotFoundException('Run not found');
      return (await serveRunFromLog(seen.runRepository as any, row, 'run_view')).run;
    }),
  };
}

describe('normalizeClientTools', () => {
  it('takes a well-formed declaration and nothing for none', () => {
    expect(normalizeClientTools(undefined)).toEqual([]);
    expect(normalizeClientTools([READ])).toEqual([READ]);
  });

  it.each([
    ['not a list', { name: 'editor_x' }],
    ['a name outside the editor_ space', [{ ...READ, name: 'ask_user' }]],
    ['a name a provider refuses', [{ ...READ, name: 'editor.read' }]],
    ['no description', [{ ...READ, description: '' }]],
    ['a schema that is not an object', [{ ...READ, parameters: { type: 'string' } }]],
    ['a duplicate', [READ, READ]],
    ['too many', Array.from({ length: 17 }, (_, i) => ({ ...READ, name: `editor_t${i}` }))],
  ])('refuses %s', (_why, raw) => {
    expect(() => normalizeClientTools(raw)).toThrow(BadRequestException);
  });

  it('offers what the run declared, and only that', () => {
    const run = { metadata: { clientTools: [READ] } } as any;
    expect(clientToolDefinitions(run)).toEqual([READ]);
    expect(isClientToolCall(run, 'editor_read_file')).toBe(true);
    expect(isClientToolCall(run, 'editor_write_file')).toBe(false);
    expect(isClientToolCall({ metadata: {} } as any, 'editor_read_file')).toBe(false);
  });
});

describe("a strategy's child runs and the editor tools", () => {
  const WRITE = { ...READ, name: 'editor_write_file', description: 'Change a file' };
  const RUN = { ...READ, name: 'editor_run_command', description: 'Run a command' };

  it('a teammate gets the parent’s editor tools, an explorer only the one that reads', () => {
    const parent = { metadata: { clientTools: [READ, WRITE, RUN] } } as any;
    expect(childClientTools(parent, false).map((t) => t.name)).toEqual(['editor_read_file', 'editor_write_file', 'editor_run_command']);
    expect(childClientTools(parent, true).map((t) => t.name)).toEqual(['editor_read_file']);
    expect(childClientTools({ metadata: {} } as any, true)).toEqual([]);
  });

  it('a read-only run never offers or takes a writing editor tool, whatever its metadata lists', () => {
    const explorer = { metadata: { readOnly: true, clientTools: [READ, WRITE, RUN] } } as any;
    expect(clientToolDefinitions(explorer).map((t) => t.name)).toEqual(['editor_read_file']);
    expect(isClientToolCall(explorer, 'editor_write_file')).toBe(false);
    expect(isClientToolCall(explorer, 'editor_run_command')).toBe(false);
    expect(isClientToolCall(explorer, 'editor_read_file')).toBe(true);
  });
});

describe('a client tool call, end to end through the step processor', () => {
  async function waitingRun() {
    const executeTool = jest.fn();
    const seen = await runAgent({
      models: single,
      modelConfig: mainModelConfig,
      streams: {
        'claude-sonnet-5': [
          anthropicTool('claude-sonnet-5', 'editor_read_file', { path: 'src/app.ts' }, 60, 12),
          anthropicText('claude-sonnet-5', 90, ['src/app.ts exports x = 1.'], 9),
        ],
      },
      run: { metadata: { clientTools: [READ] } },
      executeTool,
    });
    return { seen, executeTool };
  }

  it('offers the tool, waits for the call instead of making it, and says so after the step commits', async () => {
    const { seen, executeTool } = await waitingRun();
    expect(seen.bodies[0].body.tools.map((t: any) => t.name)).toContain('editor_read_file');
    expect(executeTool).not.toHaveBeenCalled();
    expect(seen.run.status).toBe(AgentRunStatus.WAITING_CLIENT_TOOL);
    expect(seen.run.workingMemory.pendingClientToolCalls).toEqual([
      { toolCallId: 'toolu_editor_read_file', toolName: 'editor_read_file', parameters: { path: 'src/app.ts' }, requestedAt: expect.any(String) },
    ]);
    const types = seen.events.map((e) => e.type);
    const requested = seen.events.find((e) => e.type === 'client_tool.requested')!;
    expect(requested.data).toEqual({ step: 1, toolCallId: 'toolu_editor_read_file', tool: 'editor_read_file', arguments: { path: 'src/app.ts' } });
    expect(types.indexOf('client_tool.requested')).toBeLessThan(types.lastIndexOf('step.completed'));
    expect(last(seen.events)).toEqual(expect.objectContaining({ type: 'step.completed', data: { step: 1, status: 'waiting_client_tool' } }));
    // Nothing is due: the run waits on its caller.
    expect(seen.leftover).toEqual({ 'claude-sonnet-5': [expect.any(Array)] });
  });

  it('the outcome handed back is the call’s result: a step "ran in your editor", the run resumes, the model reads it', async () => {
    const { seen } = await waitingRun();
    const runtime = runtimeOver(seen);
    const svc = new ClientToolsService(runtime as any);

    await svc.submit({ agentId: 'agent-1', runId: 'run-1', organizationId: 'org-1', userId: 'u-1', toolCallId: 'toolu_editor_read_file', result: 'export const x = 1;' });

    const row = seen.runRepository.row('run-1')!;
    expect(row.status).toBe(AgentRunStatus.RUNNING);
    expect(row.workingMemory.pendingClientToolCalls).toBeUndefined();
    expect(last(row.steps)).toMatchObject({
      type: 'tool_call',
      input: { tool: 'editor_read_file', parameters: { path: 'src/app.ts' }, ranIn: 'editor' },
      output: 'export const x = 1;',
    });
    expect(runtime.emitEvent).toHaveBeenCalledWith('run-1', 'tool.result', expect.objectContaining({ toolCallId: 'toolu_editor_read_file', success: true, ranIn: 'editor' }));
    expect(runtime.queueResume).toHaveBeenCalledWith('run-1', row.currentStep);

    await seen.drive();
    const done = seen.runRepository.row('run-1')!;
    expect(done.status).toBe(AgentRunStatus.COMPLETED);
    expect(JSON.stringify(seen.bodies[1].body.messages)).toContain('export const x = 1;');

    // Answered once: a second outcome is refused.
    await expect(
      svc.submit({ agentId: 'agent-1', runId: 'run-1', organizationId: 'org-1', userId: 'u-1', toolCallId: 'toolu_editor_read_file', result: 'again' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('takes an outcome only from the run’s own starter, in its organization, for a call it waits on', async () => {
    const { seen } = await waitingRun();
    const svc = new ClientToolsService(runtimeOver(seen) as any);
    const base = { agentId: 'agent-1', runId: 'run-1', organizationId: 'org-1', userId: 'u-1', toolCallId: 'toolu_editor_read_file', result: 'x' };

    await expect(svc.submit({ ...base, userId: 'u-other' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.submit({ ...base, organizationId: 'org-2' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.submit({ ...base, agentId: 'agent-2' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.submit({ ...base, toolCallId: 'toolu_other' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.submit({ ...base, result: undefined })).rejects.toBeInstanceOf(BadRequestException);
    expect(seen.runRepository.row('run-1')!.status).toBe(AgentRunStatus.WAITING_CLIENT_TOOL);
  });

  it("takes an outcome for a strategy's child run through its parent's agent, from the same person", async () => {
    const { seen } = await waitingRun();
    // run-1 as an explorer's child run of another agent's run: the editor knows only the parent's agent.
    const child = seen.runRepository.row('run-1')!;
    child.agentId = 'agent-explorer';
    child.parentRunId = 'run-parent';
    await seen.runRepository.save({ ...child });
    await seen.runRepository.save({ id: 'run-parent', organizationId: 'org-1', agentId: 'agent-1', userId: 'u-1', status: AgentRunStatus.RUNNING, steps: [] } as any);
    const svc = new ClientToolsService(runtimeOver(seen) as any);
    const base = { runId: 'run-1', organizationId: 'org-1', userId: 'u-1', toolCallId: 'toolu_editor_read_file', result: 'x' };

    await expect(svc.submit({ ...base, agentId: 'agent-other' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.submit({ ...base, agentId: 'agent-1', userId: 'u-other' })).rejects.toBeInstanceOf(ForbiddenException);
    await svc.submit({ ...base, agentId: 'agent-1' });
    expect(seen.runRepository.row('run-1')!.status).toBe(AgentRunStatus.RUNNING);
  });

  it('an error handed back reaches the model as the call’s failure', async () => {
    const { seen } = await waitingRun();
    const svc = new ClientToolsService(runtimeOver(seen) as any);
    await svc.submit({ agentId: 'agent-1', runId: 'run-1', organizationId: 'org-1', userId: 'u-1', toolCallId: 'toolu_editor_read_file', error: 'The user declined.' });
    const row = seen.runRepository.row('run-1')!;
    expect(last(row.steps)).toMatchObject({ type: 'tool_call', error: 'The user declined.' });
    await seen.drive();
    expect(JSON.stringify(seen.bodies[1].body.messages)).toContain('The user declined.');
  });

  it('a call nobody answers in time fails with a sentence the model reads, and the run goes on', async () => {
    const { seen } = await waitingRun();
    const runtime = runtimeOver(seen);
    const svc = new ClientToolsService(runtime as any);
    const later = new Date(Date.now() + 16 * 60_000);
    // The row was last written now; the sweep looks at runs idle past the timeout.
    jest.spyOn(seen.runRepository, 'find').mockImplementationOnce(async () => [{ id: 'run-1', organizationId: 'org-1', agentId: 'agent-1' }] as any);

    expect(await svc.expireOverdueCalls(later)).toBe(1);
    const row = seen.runRepository.row('run-1')!;
    expect(row.status).toBe(AgentRunStatus.RUNNING);
    expect(last(row.steps).error).toMatch(/^The editor did not answer within 15 minutes, so editor_read_file was not run/);
    expect(runtime.queueResume).toHaveBeenCalledWith('run-1', row.currentStep);

    // A call still within its time is left alone.
    const fresh = await waitingRun();
    const svc2 = new ClientToolsService(runtimeOver(fresh.seen) as any);
    jest.spyOn(fresh.seen.runRepository, 'find').mockImplementationOnce(async () => [{ id: 'run-1', organizationId: 'org-1', agentId: 'agent-1' }] as any);
    expect(await svc2.expireOverdueCalls(new Date())).toBe(0);
    expect(fresh.seen.runRepository.row('run-1')!.status).toBe(AgentRunStatus.WAITING_CLIENT_TOOL);
  });
});

describe('the editor workspace, beside the message and never as a local path', () => {
  it('keeps a folder name only, whatever the caller sends', () => {
    expect(workspaceOf({ name: 'shop' })).toEqual({ name: 'shop' });
    expect(workspaceOf({ name: '/Users/someone/code/shop' })).toEqual({ name: 'shop' });
    expect(workspaceOf({ name: 'C:\\Users\\someone\\shop\\' })).toEqual({ name: 'shop' });
    expect(workspaceOf({ name: '' })).toBeNull();
    expect(workspaceOf('shop')).toBeNull();
    expect(workspaceOf(undefined)).toBeNull();
  });

  it('tells the model where the user works, only on a run with client tools', () => {
    const note = editorContextNote({ metadata: { clientTools: [READ], workspace: { name: '/abs/shop' } } } as any)!;
    expect(note).toContain('[EDITOR]');
    expect(note).toContain('"shop"');
    expect(note).toContain('editor_read_file');
    expect(note).not.toContain('/abs');
    expect(editorContextNote({ metadata: { workspace: { name: 'shop' } } } as any)).toBeNull();
  });

  it('the model reads the workspace in its system prompt; the run input stays what the user typed', async () => {
    const seen = await runAgent({
      models: single,
      modelConfig: mainModelConfig,
      streams: { 'claude-sonnet-5': [anthropicText('claude-sonnet-5', 30, ['Hello.'], 3)] },
      run: { metadata: { clientTools: [READ], workspace: { name: 'shop' } } },
    });
    const body = seen.bodies[0].body;
    expect(JSON.stringify(body.system)).toContain('in the workspace \\"shop\\"');
    expect(JSON.stringify(body.messages)).not.toContain('[EDITOR]');
  });
});

describe('secrets in what the editor hands back are masked before the run keeps them', () => {
  it('env output: the step, the conversation and what the model reads carry no secret value', async () => {
    const executeTool = jest.fn();
    const seen = await runAgent({
      models: single,
      modelConfig: mainModelConfig,
      streams: {
        'claude-sonnet-5': [
          anthropicTool('claude-sonnet-5', 'editor_read_file', { path: '.env' }, 60, 12),
          anthropicText('claude-sonnet-5', 90, ['Read it.'], 9),
        ],
      },
      run: { metadata: { clientTools: [READ] } },
      executeTool,
    });
    const svc = new ClientToolsService(runtimeOver(seen) as any);
    const env = 'HOME=/home/me\nGITHUB_TOKEN=abc123secret\nexport DB_PASSWORD=hunter2\nAuthorization: Bearer ' + ['eyJhbGciOi', 'eyJzdWIiOi', 'c2lnbmF0dXJl'].join('.');
    await svc.submit({ agentId: 'agent-1', runId: 'run-1', organizationId: 'org-1', userId: 'u-1', toolCallId: 'toolu_editor_read_file', result: env });
    const row = seen.runRepository.row('run-1')!;
    const kept = String(last(row.steps).output);
    expect(kept).toContain('HOME=/home/me');
    expect(kept).toContain('GITHUB_TOKEN=[redacted]');
    expect(kept).toContain('export DB_PASSWORD=[redacted]');
    expect(kept).not.toMatch(/abc123secret|hunter2|eyJhbGci/);
    await seen.drive();
    expect(JSON.stringify(seen.bodies[1].body.messages)).not.toMatch(/abc123secret|hunter2/);
  });
});
