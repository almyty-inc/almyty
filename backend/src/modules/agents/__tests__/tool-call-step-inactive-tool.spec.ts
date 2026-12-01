import { ToolStatus } from '../../../entities/tool.entity';
import { AgentNodeExecutor } from '../agent-node-executor';
import { AgentTemplateResolver } from '../agent-template-resolver';

/**
 * A workflow tool step pinned to a tool someone turned off or deleted fails
 * with words saying so, and the tool is not run. Before, the executor was
 * called and answered "Tool is inactive, cannot execute" (or, deleted, the
 * same with "deleted").
 */
describe('a tool_call step whose tool is turned off or deleted', () => {
  function build(row: any) {
    const toolExecutor = { executeTool: jest.fn().mockResolvedValue({ success: true, data: { ok: true } }) };
    const toolRepository = { findOne: jest.fn().mockResolvedValue(row) };
    const executor = new AgentNodeExecutor(
      new AgentTemplateResolver(),
      {} as any,
      toolExecutor as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      undefined,
      undefined,
      toolRepository as any,
    );
    return { executor, toolExecutor, toolRepository };
  }

  const node: any = { id: 'tool_1', type: 'tool_call', data: { toolId: 't-1', parameterMapping: {} } };
  const context: any = { input: {}, nodes: {}, toolCalls: { count: 0 }, runLimits: { maxToolCalls: 5 } };
  const options: any = { organizationId: 'org-1', userId: 'u-1' };
  const run = (executor: AgentNodeExecutor, ctx = { ...context, toolCalls: { count: 0 } }) =>
    (executor as any).executeToolCallNode(node, ctx, options);

  it('says the tool is turned off and does not run it, nor spend the tool budget', async () => {
    const { executor, toolExecutor, toolRepository } = build({ id: 't-1', name: 'payouts_check', description: null, status: ToolStatus.INACTIVE });
    const ctx = { ...context, toolCalls: { count: 0 } };
    await expect(run(executor, ctx)).rejects.toThrow(
      'The tool "Payouts check" is turned off. Turn it back on in Tools, or pick another tool for the step.',
    );
    expect(toolExecutor.executeTool).not.toHaveBeenCalled();
    expect(ctx.toolCalls.count).toBe(0);
    expect(toolRepository.findOne.mock.calls[0][0].where).toEqual({ id: 't-1', organizationId: 'org-1' });
  });

  it('says a deleted tool was deleted', async () => {
    const { executor, toolExecutor } = build({ id: 't-1', name: 'payouts_check', description: null, status: ToolStatus.DELETED });
    await expect(run(executor)).rejects.toThrow('The tool "Payouts check" was deleted. Pick another tool for the step.');
    expect(toolExecutor.executeTool).not.toHaveBeenCalled();
  });

  it('says so when the tool is gone altogether', async () => {
    const { executor, toolExecutor } = build(null);
    await expect(run(executor)).rejects.toThrow('The tool this step runs was deleted. Pick another tool for the step.');
    expect(toolExecutor.executeTool).not.toHaveBeenCalled();
  });

  it('runs an active tool as before', async () => {
    const { executor, toolExecutor } = build({ id: 't-1', name: 'payouts_check', description: null, status: ToolStatus.ACTIVE });
    await expect(run(executor)).resolves.toMatchObject({ output: { ok: true } });
    expect(toolExecutor.executeTool).toHaveBeenCalledTimes(1);
  });
});
