import type { Agent } from '../../../entities/agent.entity';
import type { Tool } from '../../../entities/tool.entity';
import type { LlmProvider } from '../../../entities/llm-provider.entity';
import type { VisitorLimits } from '../../../entities/agent-channel.entity';
import { memorySettings, type AgentMemoryConfig } from '../../agents/agent-memory-settings';
import type { VisitorSettingField } from './web-chat-extras';

/**
 * How an agent is set up, as a web chat that offers it (`showSetup`,
 * web-chat-extras.ts) shows its visitors: the instructions it follows, the
 * model it runs on, each tool with what it takes and, for a JavaScript
 * tool, its code, what it remembers, and the limits a visitor is under.
 *
 * A whitelist, like the hosted chat's branding: provider ids, keys,
 * credentials and the organization never appear, and a tool that calls an
 * API shows its name and arguments, not its request or its auth.
 */
export interface WebChatSetupView {
  name: string;
  description: string | null;
  mode: 'workflow' | 'autonomous';
  instructions: string | null;
  personality: string | null;
  model: { connection: string; model: string | null } | null;
  tools: Array<{
    name: string;
    description: string | null;
    /** What kind of tool it is, in words. */
    kind: string;
    parameters: unknown;
    /** A JavaScript tool's code, which is the whole of what it does. */
    code: string | null;
  }>;
  memory: { enabled: boolean; whose: string; save: string };
  limits: {
    messagesPerHourPerVisitor: number | null;
    messagesPerHourPerAddress: number | null;
    costCapPerRunCents: number | null;
  };
  visitorSettings: VisitorSettingField[];
}

function kindOf(tool: Pick<Tool, 'executionMethod' | 'code' | 'httpConfig'>): string {
  switch (tool.executionMethod) {
    case 'custom':
      return 'JavaScript';
    case 'http':
      return 'HTTP request';
    case 'graphql':
      return 'GraphQL';
    case 'llm':
      return 'Model prompt';
    default:
      return tool.code ? 'JavaScript' : tool.httpConfig ? 'HTTP request' : 'API operation';
  }
}

export function webChatSetupView(input: {
  agent: Pick<Agent, 'name' | 'description' | 'mode' | 'instructions' | 'personality' | 'modelConfig' | 'memoryConfig'>;
  tools: Array<Pick<Tool, 'name' | 'description' | 'executionMethod' | 'code' | 'httpConfig' | 'parameters'>>;
  provider: Pick<LlmProvider, 'name'> | null;
  limits: VisitorLimits;
  visitorSettings: VisitorSettingField[];
}): WebChatSetupView {
  const { agent, tools, provider, limits, visitorSettings } = input;
  const memory = memorySettings(agent.memoryConfig as AgentMemoryConfig);
  const model = agent.modelConfig?.model ?? null;
  return {
    name: agent.name,
    description: agent.description || null,
    mode: agent.mode,
    instructions: agent.instructions || null,
    personality: agent.personality || null,
    model: provider || model ? { connection: provider?.name ?? 'Not chosen', model } : null,
    tools: tools.map((t) => {
      const kind = kindOf(t);
      return {
        name: t.name,
        description: t.description || null,
        kind,
        parameters: t.parameters ?? null,
        code: kind === 'JavaScript' && typeof t.code === 'string' ? t.code : null,
      };
    }),
    memory: { enabled: memory.enabled, whose: memory.whose, save: memory.save },
    limits: {
      messagesPerHourPerVisitor: limits.perUserRateLimit ?? null,
      messagesPerHourPerAddress: limits.perIpRateLimit ?? null,
      costCapPerRunCents: limits.costCapCents ?? null,
    },
    visitorSettings,
  };
}
