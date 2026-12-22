/**
 * A run's callback URL (run-callback.service.ts): what is accepted at the
 * start, what is posted when the run ends, and which run writes send it.
 * The claim that makes it go once is real Postgres's job:
 * src/test/integration/run-callback.integration.spec.ts.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { HttpException } from '@nestjs/common';

import {
  CallbackUrlRefused,
  RunCallbackService,
  acceptCallbackUrl,
  callbackBody,
  callbackUrlOf,
} from '../run-callback.service';
import { AgentRunsController } from '../agent-runs.controller';
import { AgentExecutionController } from '../agent-execution.controller';
import { AgentExecutionReaperService } from '../agent-execution-reaper.service';
import { AgentExecutionCancellationService } from '../agent-execution-cancellation.service';
import { AgentExecution, AgentExecutionStatus } from '../../../entities/agent-execution.entity';

const N8N = 'https://n8n.example.com/webhook-waiting/42?signature=tok';
const LOOPBACK = 'http://127.0.0.1:5678/webhook-waiting/42';

describe('acceptCallbackUrl', () => {
  it('takes a public URL as it is, query string and all', () => {
    expect(acceptCallbackUrl(` ${N8N} `)).toBe(N8N);
  });

  it('is undefined when none was given', () => {
    expect(acceptCallbackUrl(undefined)).toBeUndefined();
    expect(acceptCallbackUrl(null)).toBeUndefined();
    expect(acceptCallbackUrl('')).toBeUndefined();
  });

  it.each([
    LOOPBACK,
    'http://localhost:5678/webhook-waiting/42',
    'http://10.0.0.8/webhook-waiting/42',
    'http://192.168.1.20:5678/webhook-waiting/42',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]:5678/webhook-waiting/42',
    'file:///etc/passwd',
    'https://user:pw@n8n.example.com/webhook-waiting/42',
    'not a url',
  ])('refuses what an outbound webhook may not reach: %s', (url) => {
    expect(() => acceptCallbackUrl(url)).toThrow(CallbackUrlRefused);
  });

  it('refuses something that is not a string, and an overlong URL', () => {
    expect(() => acceptCallbackUrl(42)).toThrow(CallbackUrlRefused);
    expect(() => acceptCallbackUrl(`https://n8n.example.com/${'a'.repeat(2100)}`)).toThrow(CallbackUrlRefused);
  });

  it('callbackUrlOf answers a refusal with a 400 saying why', () => {
    try {
      callbackUrlOf({ callbackUrl: LOOPBACK });
      throw new Error('accepted');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpException);
      expect((err as HttpException).getStatus()).toBe(400);
      expect((err as HttpException).getResponse()).toMatchObject({ success: false, error: 'CALLBACK_URL_REFUSED' });
    }
  });
});

describe('callbackBody', () => {
  const row = { id: 'run-1', agentId: 'a-1', totalCost: 0.0123, executionTime: 4200 } as any;

  it('a completed run: the answer as text, cost, duration and the link, no error', () => {
    expect(callbackBody({ ...row, status: 'completed', output: { text: 'Approved answer' }, error: null }, 'https://app.almyty.com')).toEqual({
      runId: 'run-1',
      agentId: 'a-1',
      status: 'completed',
      output: 'Approved answer',
      cost: 0.0123,
      durationMs: 4200,
      error: null,
      runUrl: 'https://app.almyty.com/agents/a-1/runs/run-1',
    });
  });

  it('a run that did not complete carries its own error, or says how it ended', () => {
    expect(callbackBody({ ...row, status: 'failed', output: null, error: 'No model is connected' }, null)).toMatchObject({
      status: 'failed',
      output: null,
      error: 'No model is connected',
      runUrl: null,
    });
    expect(callbackBody({ ...row, status: 'cancelled', output: null, error: null }, null).error).toBe('The run ended with status "cancelled".');
  });

  it('nothing recorded is null, not 0', () => {
    expect(callbackBody({ ...row, status: 'completed', output: 'x', totalCost: 0, executionTime: 0 }, null)).toMatchObject({ cost: null, durationMs: null });
  });
});

describe('RunCallbackService.onRunWritten', () => {
  const service = new RunCallbackService({} as any, {} as any, {} as any);
  const deliverRun = jest.spyOn(service, 'deliverRun').mockResolvedValue(undefined);
  const write = (before: string, after: string, extra: object = {}) =>
    service.onRunWritten({ before: { id: 'run-1', status: before }, after: { id: 'run-1', status: after }, events: [], ...extra } as any);

  beforeEach(() => deliverRun.mockClear());

  it.each(['completed', 'failed', 'cancelled', 'timeout'])('the write that ends the run (%s) hands it on', (status) => {
    write('running', status);
    expect(deliverRun).toHaveBeenCalledWith('run-1');
  });

  it('a run approved and carried on to the end is handed on once, at the end', () => {
    write('running', 'waiting_approval');
    write('waiting_approval', 'running');
    expect(deliverRun).not.toHaveBeenCalled();
    write('running', 'completed');
    write('completed', 'completed');
    expect(deliverRun).toHaveBeenCalledTimes(1);
  });

  it('a rejected approval ends the run from waiting', () => {
    write('waiting_approval', 'cancelled');
    expect(deliverRun).toHaveBeenCalledTimes(1);
  });

  it('a step progress note is not an ending', () => {
    write('running', 'completed', { progress: true });
    expect(deliverRun).not.toHaveBeenCalled();
  });
});

describe('RunCallbackService.deliverRun', () => {
  it('a run started without a callback URL is left alone: no claim, no post', async () => {
    const runs = { findOne: jest.fn(async () => ({ id: 'run-1', status: 'completed', callbackUrl: null })), manager: { transaction: jest.fn() } };
    const webhooks = { postCallback: jest.fn() };
    await new RunCallbackService(webhooks as any, runs as any, {} as any).deliverRun('run-1');
    expect(runs.manager.transaction).not.toHaveBeenCalled();
    expect(webhooks.postCallback).not.toHaveBeenCalled();
  });

  it('reads the URL it does not read with the run by default', async () => {
    const runs = { findOne: jest.fn(async () => null), manager: {} };
    await new RunCallbackService({} as any, runs as any, {} as any).deliverRun('run-1');
    expect((runs.findOne.mock.calls[0] as any)[0].select.callbackUrl).toBe(true);
  });
});

describe('starting a run with a callback URL', () => {
  const req = { user: { sub: 'u-1', currentOrganizationId: 'org-1' } };

  it('POST /agents/:id/runs refuses a loopback callback URL before starting anything', async () => {
    const runtime = { startRun: jest.fn() };
    const controller = new AgentRunsController(runtime as any);
    await expect(controller.startRun('a-1', { input: 'hi', callbackUrl: LOOPBACK }, req)).rejects.toMatchObject({ status: 400 });
    expect(runtime.startRun).not.toHaveBeenCalled();
  });

  it('POST /agents/:id/runs hands an accepted callback URL to the run', async () => {
    const runtime = { startRun: jest.fn(async () => ({ id: 'run-1' })) };
    await new AgentRunsController(runtime as any).startRun('a-1', { input: 'hi', callbackUrl: N8N }, req);
    expect(runtime.startRun).toHaveBeenCalledWith('a-1', 'org-1', 'u-1', 'hi', expect.objectContaining({ callbackUrl: N8N }));
  });

  it('POST /agents/:id/invoke refuses a loopback callback URL before running anything', async () => {
    const agents = { getAgent: jest.fn() };
    const engine = { execute: jest.fn() };
    const controller = new AgentExecutionController(agents as any, engine as any, { startRun: jest.fn() } as any);
    await expect(controller.invokeAgent('a-1', { input: {}, callbackUrl: LOOPBACK }, req)).rejects.toMatchObject({ status: 400 });
    expect(agents.getAgent).not.toHaveBeenCalled();
    expect(engine.execute).not.toHaveBeenCalled();
  });

  it('POST /agents/:id/invoke hands an accepted callback URL to a workflow run and to an autonomous one', async () => {
    const access = { assertCanExecute: jest.fn(async () => undefined) };
    const runtime = { startRun: jest.fn(async () => ({ id: 'run-1' })), executionAccess: access };
    const engine = { execute: jest.fn(async () => ({ id: 'exec-1', status: 'completed' })) };
    const workflow = { id: 'w-1', status: 'active', mode: 'workflow' };
    const autonomous = { id: 'a-1', status: 'active', mode: 'autonomous' };

    const agents = { getAgent: jest.fn(async () => workflow) };
    await new AgentExecutionController(agents as any, engine as any, runtime as any).invokeAgent('w-1', { input: {}, callbackUrl: N8N }, req);
    expect(engine.execute).toHaveBeenCalledWith(workflow, 'org-1', 'u-1', expect.objectContaining({ callbackUrl: N8N }));

    agents.getAgent.mockResolvedValue(autonomous as any);
    await new AgentExecutionController(agents as any, engine as any, runtime as any).invokeAgent('a-1', { input: { message: 'hi' }, callbackUrl: N8N }, req);
    expect(runtime.startRun).toHaveBeenCalledWith('a-1', 'org-1', 'u-1', { message: 'hi' }, expect.objectContaining({ callbackUrl: N8N }));
  });

  it('POST /agents/:id/invoke tells an autonomous caller what input it needs, and marks where the run came from', async () => {
    const access = { assertCanExecute: jest.fn(async () => undefined) };
    const runtime = { startRun: jest.fn(async () => ({ id: 'run-1' })), executionAccess: access };
    const agents = { getAgent: jest.fn(async () => ({ id: 'a-1', status: 'active', mode: 'autonomous' })) };
    const controller = new AgentExecutionController(agents as any, { execute: jest.fn() } as any, runtime as any);

    for (const dto of [{}, { input: {} }]) {
      await expect(controller.invokeAgent('a-1', dto as any, req)).rejects.toMatchObject({
        status: 400,
        response: { message: expect.stringContaining('"input": { "message"') },
      });
    }
    expect(runtime.startRun).not.toHaveBeenCalled();

    await controller.invokeAgent('a-1', { input: { message: 'hi' }, metadata: { source: 'mcp' } }, req);
    expect(runtime.startRun).toHaveBeenCalledWith('a-1', 'org-1', 'u-1', { message: 'hi' }, expect.objectContaining({ metadata: { source: 'mcp' } }));
    await controller.invokeAgent('a-1', { input: { message: 'hi' } }, req);
    expect(runtime.startRun).toHaveBeenLastCalledWith('a-1', 'org-1', 'u-1', { message: 'hi' }, expect.objectContaining({ metadata: { source: 'api' } }));
  });
});

describe('every way a workflow run ends hands it on', () => {
  it('the reaper, for each run it timed out', async () => {
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    const rows = [
      Object.assign(new AgentExecution(), { id: 'e-1', status: AgentExecutionStatus.RUNNING, createdAt: old }),
      Object.assign(new AgentExecution(), { id: 'e-2', status: AgentExecutionStatus.RUNNING, createdAt: old }),
    ];
    const repo = {
      find: jest.fn(async () => rows),
      update: jest.fn(async () => ({ affected: 2 })),
    };
    const callbacks = { deliverExecution: jest.fn(async (_id: string) => undefined) };
    await new AgentExecutionReaperService(repo as any, callbacks as any).reapStuckExecutions();
    expect(callbacks.deliverExecution.mock.calls.map(([id]) => id)).toEqual(['e-1', 'e-2']);
  });

  it('a cancel', async () => {
    const row = Object.assign(new AgentExecution(), { id: 'e-1', organizationId: 'org-1', agentId: 'a-1', status: AgentExecutionStatus.WAITING_APPROVAL, metadata: {} });
    const repo = { findOne: jest.fn(async () => row), save: jest.fn(async (r: any) => r) };
    const callbacks = { deliverExecution: jest.fn(async (_id: string) => undefined) };
    const cancellation = new AgentExecutionCancellationService(repo as any, undefined, undefined, undefined, callbacks as any);
    await cancellation.cancel('e-1', 'org-1', 'a-1', 'u-1');
    expect(callbacks.deliverExecution).toHaveBeenCalledWith('e-1');
  });

  // The engine's every terminal write goes through commitTerminal; the
  // approval resume's refusal is the one write outside it.
  const source = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');

  it('the engine, on every terminal write it wins', () => {
    const engine = source('agent-execution.engine.ts');
    const commit = engine.slice(engine.indexOf('private async commitTerminal('));
    const won = commit.slice(0, commit.indexOf('Lost the race'));
    expect(won).toMatch(/this\.callbacks\?\.deliverExecution\(execution\.id\)/);
    expect(engine).toMatch(/callbackUrl: options\.callbackUrl/);
  });

  it('the approval resume, when the run cannot carry on', () => {
    const resume = source('workflow-approval-resume.service.ts');
    const refused = resume.slice(resume.indexOf('Could not carry on after the approval'));
    expect(refused.slice(0, 600)).toMatch(/this\.callbacks\?\.deliverExecution\(execution\.id\)/);
  });

  it('the service is provided, so the run write listener is registered at boot', () => {
    expect(source('agents.module.ts')).toMatch(/^\s+RunCallbackService,$/m);
  });
});
