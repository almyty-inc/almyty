import { NotFoundException } from '@nestjs/common';
import { AgentRuntimeService } from '../agent-runtime.service';
import { AgentExecutionEngine } from '../agent-execution.engine';

/**
 * An autonomous run calling a workflow agent runs the workflow's pipeline
 * on the workflow engine, in the calling run's scope.
 */
describe('AgentRuntimeService.runWorkflowSubAgent', () => {
  const principal = { kind: 'user', userId: 'u-1' } as any;
  const setup = (agent: any, canExecute = true) => {
    const execute = jest.fn().mockResolvedValue({ id: 'exec-1', status: 'completed', output: { answer: 'ok' }, costs: { USD: 0.01 } });
    const self: any = {
      agentRepository: { findOne: jest.fn().mockResolvedValue(agent) },
      executionAccess: {
        assertCanExecute: jest.fn(async () => {
          if (!canExecute || !agent) throw new NotFoundException('Agent not found');
        }),
      },
      moduleRef: { get: jest.fn((token: any) => (token === AgentExecutionEngine ? { execute } : undefined)) },
    };
    const call = () =>
      AgentRuntimeService.prototype.runWorkflowSubAgent.call(self, 'flow-1', 'org-1', 'u-1', 'Review this', { principal, parentRunId: 'run-1' });
    return { self, execute, call };
  };

  it('runs the pipeline with the call text as input.message, in the parent scope', async () => {
    const agent = { id: 'flow-1', name: 'Second Look', mode: 'workflow', status: 'active', organizationId: 'org-1' };
    const { execute, call, self } = setup(agent);
    const out = await call();
    expect(out).toMatchObject({ status: 'completed', output: { answer: 'ok' } });
    expect(self.agentRepository.findOne).toHaveBeenCalledWith({ where: { id: 'flow-1', organizationId: 'org-1' } });
    expect(execute).toHaveBeenCalledWith(
      agent,
      'org-1',
      'u-1',
      expect.objectContaining({ input: { message: 'Review this' }, principal, metadata: expect.objectContaining({ parentRunId: 'run-1' }) }),
      undefined,
      expect.objectContaining({ nestingDepth: 1, workspaceRunId: 'run-1' }),
    );
  });

  it('refuses a workflow agent that is not active', async () => {
    const { execute, call } = setup({ id: 'flow-1', name: 'Second Look', mode: 'workflow', status: 'draft' });
    await expect(call()).rejects.toThrow(/draft; only an active agent can be called/);
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuses, as not found, an agent the run may not execute', async () => {
    const { execute, call } = setup({ id: 'flow-1', name: 'Private', mode: 'workflow', status: 'active' }, false);
    await expect(call()).rejects.toThrow(NotFoundException);
    expect(execute).not.toHaveBeenCalled();
  });
});
