import { AgentPipeline } from '../../entities/agent.entity';
import { askMeFirstTemplate } from './ask-me-first.template';

/** Something a draft made from a template needs before it can run as shown. */
export interface AgentTemplateNeed {
  /** model: any connected model. second_provider: a model from a second provider. source: tools the person connects. */
  kind: 'model' | 'second_provider' | 'source';
  label: string;
}

export interface AgentTemplate {
  id: string;
  name: string;
  description: string;
  category: string;
  /** Unset: a workflow when the pipeline has steps (the builder's templateMode). */
  mode?: 'workflow' | 'autonomous';
  personality?: string;
  instructions?: string;
  /** One of the website's examples, linked as /auth/register?template=<id>. */
  launchExample?: boolean;
  needs?: AgentTemplateNeed[];
  /** A typical run, for the cost shown before the first run. */
  typicalRun?: { modelCalls: number; inputTokens: number; outputTokens: number };
  /**
   * Numbers a visitor may set before signing up (the try page's travel
   * time), written into the instructions where `{{key}}` stands. Only whole
   * numbers within bounds: nothing a link carries is ever free text.
   */
  settings?: AgentTemplateSetting[];
  pipeline: AgentPipeline;
  /**
   * JavaScript tools the template brings (ask-me-first: its time check),
   * made in the caller's organization with the draft. Code the template
   * ships, never anything a link carries.
   */
  tools?: AgentTemplateTool[];
  /** The line a web chat of this agent opens with. */
  greeting?: string;
  /** Example messages to start with. */
  suggestedPrompts?: string[];
}

export interface AgentTemplateSetting {
  key: string;
  label: string;
  default: number;
  min: number;
  max: number;
  /** Shown after the number ("minutes"). */
  unit?: string;
}

/** A JavaScript tool a template brings, made in the organization with the draft. */
export interface AgentTemplateTool {
  name: string;
  description: string;
  /** The body of an async function with `params` bound (JavaScript tool sandbox). */
  code: string;
  /** JSON Schema of its arguments. */
  parameters: Record<string, any>;
}

/**
 * Static catalog of starter agent templates exposed via
 * `GET /agents/templates`. Pure data — no DI, no DB. Settings are shown at
 * their defaults; renderAgentTemplate fills in other values.
 */
export function getAgentTemplates(): AgentTemplate[] {
  return rawTemplates().map((t) => fill(t, {}));
}

function rawTemplates(): AgentTemplate[] {
    return [
      {
        id: 'simple-chat',
        name: 'Simple Chat Agent',
        description: 'A single model with tools — the basic conversational agent',
        category: 'basic',
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', position: { x: 50, y: 200 }, config: {}, data: { schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } } } as any,
            { id: 'llm_1', type: 'llm_call', position: { x: 350, y: 200 }, config: {}, data: { providerId: '', userPromptTemplate: '{{input.message}}', systemPrompt: 'You are a helpful assistant.' } } as any,
            { id: 'output_1', type: 'output', position: { x: 650, y: 200 }, config: {}, data: { mapping: '{{nodes.llm_1.output}}' } } as any,
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'llm_1' },
            { id: 'e2', source: 'llm_1', target: 'output_1' },
          ],
        },
      },
      {
        id: 'multi-llm-consensus',
        name: 'Multi-LLM Consensus',
        description: 'Send the prompt to several models in parallel, then use a judge to pick the best answer',
        category: 'advanced',
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', position: { x: 50, y: 250 }, config: {}, data: { schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } } } as any,
            { id: 'parallel_1', type: 'parallel', position: { x: 250, y: 250 }, config: {} } as any,
            { id: 'llm_a', type: 'llm_call', position: { x: 500, y: 100 }, config: {}, data: { providerId: '', userPromptTemplate: '{{input.message}}', systemPrompt: 'You are a helpful assistant.' } } as any,
            { id: 'llm_b', type: 'llm_call', position: { x: 500, y: 400 }, config: {}, data: { providerId: '', userPromptTemplate: '{{input.message}}', systemPrompt: 'You are a helpful assistant.' } } as any,
            { id: 'merge_1', type: 'merge', position: { x: 750, y: 250 }, config: {}, data: { strategy: 'best_of_n', judgeConfig: { providerId: '' } } } as any,
            { id: 'output_1', type: 'output', position: { x: 1000, y: 250 }, config: {}, data: { mapping: '{{nodes.merge_1.output}}' } } as any,
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'parallel_1' },
            { id: 'e2', source: 'parallel_1', target: 'llm_a' },
            { id: 'e3', source: 'parallel_1', target: 'llm_b' },
            { id: 'e4', source: 'llm_a', target: 'merge_1' },
            { id: 'e5', source: 'llm_b', target: 'merge_1' },
            { id: 'e6', source: 'merge_1', target: 'output_1' },
          ],
        },
      },
      {
        id: 'research-agent',
        name: 'Research Agent',
        description: 'Extract facts with one model, then summarize with another — sequential chain',
        category: 'advanced',
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', position: { x: 50, y: 200 }, config: {}, data: { schema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] } } } as any,
            { id: 'llm_extract', type: 'llm_call', position: { x: 300, y: 200 }, config: {}, data: { providerId: '', userPromptTemplate: 'Research and list key facts about: {{input.topic}}', systemPrompt: 'You are a research assistant. List facts as bullet points.', responseFormat: 'text' } } as any,
            { id: 'transform_1', type: 'transform', position: { x: 550, y: 200 }, config: {}, data: { expression: '{{nodes.llm_extract.output}}' } } as any,
            { id: 'llm_summarize', type: 'llm_call', position: { x: 800, y: 200 }, config: {}, data: { providerId: '', userPromptTemplate: 'Write a concise summary from these facts:\n\n{{nodes.transform_1.output}}', systemPrompt: 'You are a skilled writer. Produce clear, concise summaries.' } } as any,
            { id: 'output_1', type: 'output', position: { x: 1050, y: 200 }, config: {}, data: { mapping: '{{nodes.llm_summarize.output}}' } } as any,
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'llm_extract' },
            { id: 'e2', source: 'llm_extract', target: 'transform_1' },
            { id: 'e3', source: 'transform_1', target: 'llm_summarize' },
            { id: 'e4', source: 'llm_summarize', target: 'output_1' },
          ],
        },
      },
      {
        id: 'tool-augmented',
        name: 'Tool-Augmented Agent',
        description: 'A model with access to your API tools — the standard agentic pattern',
        category: 'basic',
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', position: { x: 50, y: 200 }, config: {}, data: { schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } } } as any,
            { id: 'llm_1', type: 'llm_call', position: { x: 350, y: 200 }, config: {}, data: { providerId: '', userPromptTemplate: '{{input.message}}', systemPrompt: 'You are a helpful assistant with access to tools. Use them when needed.', toolIds: [], maxToolRounds: 5 } } as any,
            { id: 'output_1', type: 'output', position: { x: 650, y: 200 }, config: {}, data: { mapping: '{{nodes.llm_1.output}}' } } as any,
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'llm_1' },
            { id: 'e2', source: 'llm_1', target: 'output_1' },
          ],
        },
      },
      ...LAUNCH_TEMPLATES,
    ];
}

/**
 * The three examples the website's "Build this" buttons link to
 * (`/auth/register?template=<id>`). Their ids are part of that link: keep
 * them stable. Each is an autonomous agent made of words (a name, a
 * personality, instructions) and, for ask-me-first, the code of its own
 * time check tool. No connections, keys or memory come with it: whoever
 * builds one connects their own (`needs` says what).
 */
const LAUNCH_TEMPLATES: AgentTemplate[] = [
  askMeFirstTemplate(),
  {
    id: 'get-another-opinion',
    name: 'Get another opinion',
    description: 'Two models read the same text separately. You see each point with the passage it is about, and which points only one of them raised.',
    category: 'example',
    mode: 'autonomous',
    launchExample: true,
    personality: 'Plain and precise. Short points, each with the exact passage quoted.',
    instructions: [
      'You review a short text, such as a contract clause, an offer or an email.',
      '',
      'Name each point you would question. Quote the exact passage and say in one sentence why it matters.',
      '',
      'If nothing stands out, say so. Do not invent a problem to have something to say.',
      '',
      'At the end, list which points every reviewer raised and which only one of them did.',
    ].join('\n'),
    needs: [
      { kind: 'model', label: 'A model' },
      { kind: 'second_provider', label: 'A second model from another provider' },
    ],
    typicalRun: { modelCalls: 3, inputTokens: 2_500, outputTokens: 500 },
    pipeline: { nodes: [], edges: [] },
  },
  {
    id: 'let-someone-else-use-it',
    name: 'Product questions',
    description: 'Answers questions only from a source you connect, names where each answer came from, and says so when the source has no answer. Share it with a link.',
    category: 'example',
    mode: 'autonomous',
    launchExample: true,
    personality: 'Warm and clear. Short answers, plain words.',
    instructions: [
      'You answer questions about our product from people outside the team.',
      '',
      'Answer only from the connected source: search it first, and name the article or page you used.',
      '',
      'If the source does not answer the question, say so plainly and suggest the contact page. Do not guess.',
      '',
      'Never promise prices, discounts or delivery dates, and never do anything except read the source.',
    ].join('\n'),
    needs: [
      { kind: 'model', label: 'A model' },
      { kind: 'source', label: 'Your own source, such as your help center' },
    ],
    typicalRun: { modelCalls: 3, inputTokens: 4_000, outputTokens: 400 },
    pipeline: { nodes: [], edges: [] },
  },
];

/** Where an agent made from a template keeps the template's id (`agents.metadata`). */
export const AGENT_TEMPLATE_METADATA_KEY = 'templateId';

/** The template with this id, or undefined: only ids in the catalog are ever used. */
export function findAgentTemplate(id: unknown): AgentTemplate | undefined {
  if (typeof id !== 'string' || !id) return undefined;
  return getAgentTemplates().find((t) => t.id === id);
}

export function isKnownAgentTemplateId(id: unknown): id is string {
  return findAgentTemplate(id) !== undefined;
}
/**
 * The values of a template's settings in `raw`: declared keys only, whole
 * numbers within their bounds. Anything else is dropped, never an error, so
 * a mangled link still gets the example with its defaults.
 */
export function sanitizeTemplateSettings(templateId: unknown, raw: unknown): Record<string, number> {
  const declared = rawTemplates().find((t) => t.id === templateId)?.settings ?? [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const s of declared) {
    const value = Number((raw as Record<string, unknown>)[s.key]);
    if (Number.isInteger(value) && value >= s.min && value <= s.max) out[s.key] = value;
  }
  return out;
}

/** `travelMinutes:60,other:3` as an object; the shape a link and the stored attribution carry. */
export function parseTemplateSettings(encoded: unknown): Record<string, number> {
  if (typeof encoded !== 'string') return {};
  const out: Record<string, number> = {};
  for (const pair of encoded.split(',').slice(0, 10)) {
    const m = /^([A-Za-z][A-Za-z0-9]{0,39}):(\d{1,6})$/.exec(pair.trim());
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

export function encodeTemplateSettings(settings: Record<string, number>): string {
  return Object.entries(settings).map(([k, v]) => `${k}:${v}`).join(',');
}

/**
 * The template with its settings filled in: the given values (sanitized),
 * defaults for the rest. Undefined for an id outside the catalog.
 */
export function renderAgentTemplate(id: unknown, settings: Record<string, number> = {}): AgentTemplate | undefined {
  const raw = rawTemplates().find((t) => t.id === id);
  return raw ? fill(raw, sanitizeTemplateSettings(id, settings)) : undefined;
}

function fill(template: AgentTemplate, values: Record<string, number>): AgentTemplate {
  if (!template.settings?.length || !template.instructions) return template;
  let instructions = template.instructions;
  for (const s of template.settings) instructions = instructions.split(`{{${s.key}}}`).join(String(values[s.key] ?? s.default));
  return { ...template, instructions };
}
