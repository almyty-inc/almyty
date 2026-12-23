import { NotFoundException } from '@nestjs/common';

import { runUsage, usageSplitState } from '../compat-agent-invoker.service';
import { compatAgentRef, readableModelId, resolveCompatAgent } from '../compat-auth.helper';
import { unsupportedAnthropicField } from '../compat-conversation.helper';
import { autonomousInputProblem } from '../dto/invoke-agent.dto';
import { gatewayAcceptsKeys } from '../../gateways/gateway-access';
import { SkillRendererHelper } from '../../tools/skill-renderer.helper';

/**
 * Using an almyty agent from a coding harness (Claude Code, OpenCode, Pi)
 * without workarounds: the pieces the compat routes, the invoke endpoint and
 * gateway keys rest on.
 */
describe('using an almyty agent from a coding harness', () => {
  const key = (over: Record<string, any> = {}) =>
    ({ id: 'k1', organizationId: 'org-1', userId: 'u1', organization: { slug: 'acme' }, ...over }) as any;

  describe('Anthropic fields a harness sends', () => {
    it('ignores thinking, tools and tool_choice instead of refusing them', () => {
      expect(
        unsupportedAnthropicField({
          thinking: { type: 'enabled', budget_tokens: 31999 },
          tools: [{ name: 'Bash' }],
          tool_choice: { type: 'auto' },
          metadata: { user_id: 'x' },
        }),
      ).toBeNull();
    });

    it('still refuses sampling it cannot honour', () => {
      expect(unsupportedAnthropicField({ top_k: 3 })?.param).toBe('top_k');
    });
  });

  describe('runUsage: an autonomous run reports its steps split', () => {
    it('sums the input/output tokens each step recorded', () => {
      const usage = runUsage({
        totalTokens: 150,
        steps: [
          { type: 'llm', tokens: { input: 80, output: 20 }, timestamp: '' },
          { type: 'tool', timestamp: '' },
          { type: 'llm', tokens: { input: 40, output: 10 }, timestamp: '' },
        ],
      } as any);
      expect(usage).toEqual({ inputTokens: 120, outputTokens: 30, totalTokens: 150 });
      expect(usageSplitState(usage)).toBe('measured');
    });

    it('is zero and unavailable for a run whose steps reported nothing', () => {
      const usage = runUsage({ totalTokens: 0, steps: [] } as any);
      expect(usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
      expect(usageSplitState(usage)).toBe('unavailable');
    });
  });

  describe('readable model ids', () => {
    it('names an agent as agent:<org-slug>/<agent-slug>', () => {
      expect(readableModelId({ name: 'Support Agent (EU)' }, 'acme')).toBe('agent:acme/support-agent-eu');
      expect(readableModelId({ name: 'Support' }, null)).toBe('agent:support');
      expect(readableModelId({ name: '***' }, 'acme')).toBeNull();
    });

    it('drops the key organization prefix, and refuses another organization', () => {
      expect(compatAgentRef('agent:acme/support-agent', key())).toBe('support-agent');
      expect(compatAgentRef('agent:ACME/support-agent', key())).toBe('support-agent');
      expect(compatAgentRef('agent:support-agent', key())).toBe('support-agent');
      expect(() => compatAgentRef('agent:other/support-agent', key())).toThrow(NotFoundException);
    });

    it('resolves the readable id by the slug of the agent name', async () => {
      const agent = { id: 'a1', name: 'Support Agent (EU)', status: 'active', organizationId: 'org-1' };
      const agents = {
        getAgent: jest.fn(),
        findByName: jest.fn(async () => null),
        findAllActive: jest.fn(async () => [agent, { id: 'a2', name: 'Other', status: 'active' }]),
      };
      const access = { canExecute: jest.fn(async () => ({ allowed: true })) };
      const resolved = await resolveCompatAgent(agents as any, 'agent:acme/support-agent-eu', key(), access as any);
      expect(resolved).toBe(agent);
      expect(agents.findByName).toHaveBeenCalledWith('support-agent-eu', 'org-1', 'u1');
    });

    it('resolves the short form and the readable id /v1/models lists to the same agent', async () => {
      const agent = { id: 'a1', name: 'Open Coder v2', status: 'active', organizationId: 'org-1' };
      const agents = {
        getAgent: jest.fn(),
        findByName: jest.fn(async () => null),
        findAllActive: jest.fn(async () => [agent, { id: 'a2', name: 'Open Coder', status: 'active' }]),
      };
      const access = { canExecute: jest.fn(async () => ({ allowed: true })) };
      expect(readableModelId(agent, 'acme')).toBe('agent:acme/open-coder-v2');
      for (const model of ['agent:open-coder-v2', 'agent:acme/open-coder-v2', 'open-coder-v2']) {
        await expect(resolveCompatAgent(agents as any, model, key(), access as any)).resolves.toBe(agent);
      }
    });

    it('does not guess between two agents with the same slug', async () => {
      const agents = {
        getAgent: jest.fn(),
        findByName: jest.fn(async () => null),
        findAllActive: jest.fn(async () => [
          { id: 'a1', name: 'Support', status: 'active' },
          { id: 'a2', name: 'support!', status: 'active' },
        ]),
      };
      const access = { canExecute: jest.fn(async () => ({ allowed: true })) };
      await expect(resolveCompatAgent(agents as any, 'agent:acme/support', key(), access as any)).rejects.toThrow(NotFoundException);
    });
  });

  describe('autonomousInputProblem: POST /agents/:id/invoke', () => {
    it('explains a missing or empty input instead of failing deep in the run', () => {
      expect(autonomousInputProblem(undefined)).toMatch(/input is required.*"input": \{ "message"/);
      expect(autonomousInputProblem({})).toMatch(/input is empty/);
      expect(autonomousInputProblem({ message: '  ' })).toMatch(/input is empty/);
      expect(autonomousInputProblem(['x'])).toMatch(/must be an object/);
    });

    it('accepts a task', () => {
      expect(autonomousInputProblem({ message: 'what is due today?' })).toBeNull();
      expect(autonomousInputProblem({ ticketId: 42 })).toBeNull();
      expect(autonomousInputProblem('do it')).toBeNull();
    });
  });

  describe('gatewayAcceptsKeys', () => {
    it('is false for members-only and open endpoints, which ignore keys', () => {
      for (const accessScope of ['org', 'team', 'private', 'external_open']) {
        expect(gatewayAcceptsKeys({ type: 'mcp', accessScope } as any)).toBe(false);
      }
    });

    it('is true where keys are checked', () => {
      expect(gatewayAcceptsKeys({ type: 'mcp', accessScope: 'external_protected' } as any)).toBe(true);
      expect(gatewayAcceptsKeys({ type: 'mcp', accessScope: 'org', isSystem: true } as any)).toBe(true);
      expect(gatewayAcceptsKeys({ type: 'slack', accessScope: 'org' } as any)).toBe(true);
    });
  });

  describe('API tool skills installed from a gateway', () => {
    const tool: any = {
      id: 't1',
      name: 'listPets',
      description: 'List pets',
      parameters: { type: 'object', properties: { limit: { type: 'integer' } }, required: ['limit'] },
      operation: { id: 'op1', method: 'GET', endpoint: '/pets', api: { baseUrl: 'https://internal.petstore.local/v1', type: 'openapi' } },
    };
    const renderer = new SkillRendererHelper();

    it('call through the gateway and do not hand out the upstream address', () => {
      const md = renderer.renderToolSkillMd(tool, 'pets-list-pets', { orgSlug: 'acme', gatewaySlug: 'pets' });
      expect(md).not.toContain('internal.petstore.local');
      expect(md).not.toContain('curl');
      expect(md).toContain('almyty-skills run acme/pets/pets-list-pets --limit');
      expect(md).toContain('"limit"');
    });

    it('a tool exported on its own still shows its endpoint', () => {
      expect(renderer.renderToolSkillMd(tool)).toContain('https://internal.petstore.local/v1/pets');
    });
  });
});
