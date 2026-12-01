import { LlmChatHelper } from '../llm-chat.helper';
import { LlmProvider, LlmProviderStatus, LlmProviderType } from '../../../entities/llm-provider.entity';
import { ToolStatus } from '../../../entities/tool.entity';

/**
 * A workflow llm_call step names its tools by id (toolIds). A tool among
 * them that someone turned off or deleted was still offered to the model:
 * the ids were read with no status, so the model saw it and its call then
 * failed in the executor. Only active tools are offered now, as for an
 * agent's own tools (agents/agent-tool-scope.ts).
 */
describe('LlmChatHelper offers only active tools named by id', () => {
  const provider = Object.assign(new LlmProvider(), {
    id: 'p-1', organizationId: 'org', name: 'p', type: LlmProviderType.OPENAI, status: LlmProviderStatus.ACTIVE, isHealthy: true, configuration: { model: 'm' },
  });

  function build() {
    const session = { id: 'conv-1', organizationId: 'org', userId: 'u', context: {} };
    const find = jest.fn().mockRejectedValue(new Error('stop after the tool query'));
    const runner = {
      resolveProviderSecrets: jest.fn().mockResolvedValue(undefined),
      resolveAttachments: jest.fn(async (_o: unknown, _p: unknown, request: unknown) => request),
      resolveOutputLimit: jest.fn(async (_o: unknown, _p: unknown, request: unknown) => request),
      prepareTools: jest.fn().mockResolvedValue([]),
    };
    const helper = new LlmChatHelper(
      {} as any,
      { save: jest.fn().mockResolvedValue(session), findOne: jest.fn() } as any,
      { create: jest.fn((m: any) => m), save: jest.fn() } as any,
      { find } as any,
      {} as any,
      { log: jest.fn() } as any,
      { calculateProviderCost: jest.fn().mockReturnValue(0) } as any,
      { getProvider: jest.fn().mockResolvedValue(provider) } as any,
      { bumpSessionStats: jest.fn(), bumpProviderStats: jest.fn() } as any,
      runner as any,
      { resolve: jest.fn() } as any,
      { warmOrg: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { helper, find };
  }

  const expectActiveOnly = (find: jest.Mock) => {
    expect(find).toHaveBeenCalledTimes(1);
    const [{ where }] = find.mock.calls[0];
    expect(where).toEqual([
      { id: 't-1', organizationId: 'org', status: ToolStatus.ACTIVE },
      { id: 't-2', organizationId: 'org', status: ToolStatus.ACTIVE },
    ]);
  };

  it('in a chat', async () => {
    const { helper, find } = build();
    await helper.chat('p-1', { messages: [], toolIds: ['t-1', 't-2'] } as any, 'org', 'u').catch(() => undefined);
    expectActiveOnly(find);
  });

  it('in a streamed chat', async () => {
    const { helper, find } = build();
    await helper.chatStream('p-1', { messages: [], toolIds: ['t-1', 't-2'] } as any, 'org', 'u', () => undefined).catch(() => undefined);
    expectActiveOnly(find);
  });
});
