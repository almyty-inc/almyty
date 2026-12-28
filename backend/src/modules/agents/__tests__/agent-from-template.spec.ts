import { readFileSync } from 'fs';
import { join } from 'path';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException } from '@nestjs/common';
import { AgentsService } from '../agents.service';
import { AgentAuditService } from '../agent-audit.service';
import { AgentValidationHelper } from '../agent-validation.helper';
import { AgentReadinessService } from '../agent-readiness.service';
import { AccessPolicyService } from '../../../common/authorization/access-policy.service';
import { Agent, AgentStatus } from '../../../entities/agent.entity';
import { AgentExecution } from '../../../entities/agent-execution.entity';
import { Organization } from '../../../entities/organization.entity';
import { User } from '../../../entities/user.entity';
import { AgentChannelsService } from '../../agent-channels/agent-channels.service';
import {
  AGENT_TEMPLATE_METADATA_KEY,
  encodeTemplateSettings,
  findAgentTemplate,
  getAgentTemplates,
  isKnownAgentTemplateId,
  parseTemplateSettings,
  renderAgentTemplate,
  sanitizeTemplateSettings,
} from '../agent-templates';
import { ToolsService } from '../../tools/tools.service';
import { sealHandoff } from '../../gateways/channels/template-handoff';
import { snapshotEnv } from '../../../test/env';

/**
 * A "Build this" link on the website (`/auth/register?template=<id>`) ends
 * at POST /agents/from-template: the person's own draft of the example.
 * Only catalog ids, only the template's words, nobody's access.
 */

const PROVIDER = '11111111-1111-4111-8111-111111111111';
const LAUNCH_IDS = ['ask-me-first', 'get-another-opinion', 'let-someone-else-use-it'];

function setup(existing: any = null) {
  const rows = new Map<string, any>();
  const queries: Array<{ where: string; params: any }> = [];
  const qb: any = {
    where: jest.fn((where: string, params: any) => (queries.push({ where, params }), qb)),
    andWhere: jest.fn((where: string, params: any) => (queries.push({ where, params }), qb)),
    orderBy: jest.fn(() => qb),
    getOne: jest.fn(async () => existing),
  };
  const agentRepo: any = {
    create: jest.fn((row: any) => ({ ...row })),
    save: jest.fn(async (row: any) => {
      const saved = { ...row, id: row.id ?? `agent-${rows.size + 1}` };
      rows.set(saved.id, saved);
      return saved;
    }),
    findOne: jest.fn(async () => null),
    createQueryBuilder: jest.fn(() => qb),
    manager: {
      getRepository: jest.fn(() => ({
        find: jest.fn(async (opts: any) => {
          const ids = opts?.where?.id?.value ?? [];
          return ids.map((id: string) => ({ id, organizationId: 'org-1', visibility: 'org', ownerUserId: null, isActive: true }));
        }),
        findOne: jest.fn(async () => null),
      })),
    },
  };
  return { rows, agentRepo, queries };
}

let toolsCreated: any[] = [];
beforeEach(() => {
  toolsCreated = [];
});

async function serviceWith(agentRepo: any): Promise<AgentsService> {
  const module = await Test.createTestingModule({
    providers: [
      AgentsService,
      { provide: getRepositoryToken(Agent), useValue: agentRepo },
      { provide: getRepositoryToken(AgentExecution), useValue: {} },
      { provide: getRepositoryToken(Organization), useValue: { findOne: jest.fn(async () => ({ id: 'org-1' })) } },
      { provide: getRepositoryToken(User), useValue: { findOne: jest.fn() } },
      { provide: AgentAuditService, useValue: { log: jest.fn() } },
      AgentValidationHelper,
      { provide: AgentReadinessService, useValue: { assertReady: jest.fn(), inspect: jest.fn() } },
      {
        provide: AccessPolicyService,
        useValue: {
          canAccess: jest.fn().mockResolvedValue({ allowed: true, reason: 'ok' }),
          assertCanScopeToTeam: jest.fn().mockResolvedValue(undefined),
        },
      },
      { provide: AgentChannelsService, useValue: { removeAllOf: jest.fn() } },
      // The tools a template ships (ask-me-first's time check) are made through ToolsService.
      {
        provide: ToolsService,
        useValue: {
          createTool: jest.fn(async (dto: any) => {
            toolsCreated.push(dto);
            return { id: `tool-${toolsCreated.length}`, ...dto };
          }),
        },
      },
    ],
  }).compile();
  return module.get(AgentsService);
}

describe('the launch examples in the template catalog', () => {
  it.each(LAUNCH_IDS)('%s is a catalog id: autonomous, words only, with what it needs and a typical run', (id) => {
    const t = findAgentTemplate(id)!;
    expect(t).toBeDefined();
    expect(t.launchExample).toBe(true);
    expect(t.mode).toBe('autonomous');
    expect(t.instructions?.length).toBeGreaterThan(50);
    expect(t.needs?.some((n) => n.kind === 'model')).toBe(true);
    expect(t.typicalRun?.modelCalls).toBeGreaterThan(0);
    expect(t.pipeline).toEqual({ nodes: [], edges: [] });
    // Nothing that could carry somebody's access.
    const json = JSON.stringify(t);
    for (const field of ['toolIds', 'credential', 'apiKey', 'providerId', 'connection', 'memoryConfig']) {
      expect(json).not.toContain(field);
    }
  });

  it('ids are unique across the catalog', () => {
    const ids = getAgentTemplates().map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('a second opinion needs a second provider; product questions need your own source', () => {
    expect(findAgentTemplate('get-another-opinion')!.needs!.map((n) => n.kind)).toContain('second_provider');
    expect(findAgentTemplate('let-someone-else-use-it')!.needs!.map((n) => n.kind)).toContain('source');
  });

  it.each([undefined, null, '', 'nope', 'ASK-ME-FIRST', '../ask-me-first', 42])('%p is not a template id', (id) => {
    expect(isKnownAgentTemplateId(id)).toBe(false);
    expect(findAgentTemplate(id)).toBeUndefined();
  });
});

describe('AgentsService.createFromTemplate', () => {
  it('makes a private draft of the example for the caller, with the template id in metadata and only the tool it ships', async () => {
    const { agentRepo } = setup();
    const service = await serviceWith(agentRepo);
    const { agent, created } = await service.createFromTemplate('ask-me-first', 'org-1', 'user-1');
    const t = findAgentTemplate('ask-me-first')!;
    expect(created).toBe(true);
    expect(agent).toMatchObject({
      name: t.name,
      description: t.description,
      mode: 'autonomous',
      status: AgentStatus.DRAFT,
      personality: t.personality,
      instructions: t.instructions,
      // Its time check: code the catalog ships, made as a JavaScript tool in this org.
      toolIds: ['tool-1'],
      memoryConfig: null,
      visibility: 'private',
      createdBy: 'user-1',
      organizationId: 'org-1',
    });
    expect(toolsCreated).toEqual([
      expect.objectContaining({ name: 'check_arrival_time', executionMethod: 'custom', code: t.tools![0].code, metadata: { template: 'ask-me-first' } }),
    ]);
    expect(agent.metadata).toEqual({ [AGENT_TEMPLATE_METADATA_KEY]: 'ask-me-first' });
  });

  it('a template without tools makes none', async () => {
    const { agentRepo } = setup();
    const service = await serviceWith(agentRepo);
    const { agent } = await service.createFromTemplate('get-another-opinion', 'org-1', 'user-1');
    expect(agent.toolIds).toEqual([]);
    expect(toolsCreated).toEqual([]);
  });

  it('starts on the models the caller chose among their own connections', async () => {
    const { agentRepo } = setup();
    const service = await serviceWith(agentRepo);
    const models = { strategy: 'single' as const, roles: [{ key: 'main', name: 'Main', purpose: 'main' as const, kind: 'model' as const, providerId: PROVIDER, model: 'claude-haiku-5-5' }] };
    const { agent } = await service.createFromTemplate('ask-me-first', 'org-1', 'user-1', { models });
    expect(agent.models?.roles[0]).toMatchObject({ providerId: PROVIDER, model: 'claude-haiku-5-5' });
    expect(agent.modelConfig).toMatchObject({ providerId: PROVIDER, model: 'claude-haiku-5-5' });
  });

  it('refuses an id outside the catalog with a 404 and creates nothing', async () => {
    const { agentRepo, rows } = setup();
    const service = await serviceWith(agentRepo);
    await expect(service.createFromTemplate('somebody-elses-agent', 'org-1', 'user-1')).rejects.toBeInstanceOf(NotFoundException);
    expect(rows.size).toBe(0);
  });

  it('hands back the draft this user made from the same template in the last day, so two sign-ins make one draft', async () => {
    const existing = { id: 'agent-earlier', name: 'Ask me first', metadata: { templateId: 'ask-me-first' } };
    const { agentRepo, rows, queries } = setup(existing);
    const service = await serviceWith(agentRepo);
    const { agent, created } = await service.createFromTemplate('ask-me-first', 'org-1', 'user-1');
    expect(created).toBe(false);
    expect(agent).toBe(existing);
    expect(rows.size).toBe(0);
    // Looked up within this org, for this user, as a draft, by this template.
    const params = Object.assign({}, ...queries.map((q) => q.params));
    expect(params).toMatchObject({ organizationId: 'org-1', userId: 'user-1', status: AgentStatus.DRAFT, templateId: 'ask-me-first' });
    expect(params.since).toBeInstanceOf(Date);
  });
});

describe('a change the visitor made before signing up', () => {
  it('ask-me-first declares travelMinutes; the catalog shows the default, never the placeholder', () => {
    const t = findAgentTemplate('ask-me-first')!;
    expect(t.settings?.map((s) => s.key)).toEqual(['travelMinutes']);
    expect(t.instructions).toContain('is 30 minutes');
    for (const t of getAgentTemplates()) expect(t.instructions ?? '').not.toContain('{{');
  });

  it('renderAgentTemplate writes the visitor\'s value in, and ignores undeclared or out-of-range values', () => {
    expect(renderAgentTemplate('ask-me-first', { travelMinutes: 60 })!.instructions).toContain('is 60 minutes');
    expect(renderAgentTemplate('ask-me-first', { travelMinutes: 100000 })!.instructions).toContain('is 30 minutes');
    expect(renderAgentTemplate('ask-me-first', { travelMinutes: 1.5 })!.instructions).toContain('is 30 minutes');
    expect(sanitizeTemplateSettings('ask-me-first', { travelMinutes: '45', other: 3 })).toEqual({ travelMinutes: 45 });
    expect(renderAgentTemplate('nope', { travelMinutes: 60 })).toBeUndefined();
  });

  it('parse and encode round-trip the link form', () => {
    expect(parseTemplateSettings('travelMinutes:60')).toEqual({ travelMinutes: 60 });
    expect(parseTemplateSettings('travelMinutes:sixty,x')).toEqual({});
    expect(encodeTemplateSettings({ travelMinutes: 60 })).toBe('travelMinutes:60');
  });

  it('the draft carries the changed travel time in its instructions', async () => {
    const { agentRepo } = setup();
    const service = await serviceWith(agentRepo);
    const { agent } = await service.createFromTemplate('ask-me-first', 'org-1', 'user-1', { settings: { travelMinutes: 60 } });
    expect(agent.instructions).toContain('travel time from landing to the first meeting is 60 minutes');
    expect(agent.instructions).not.toContain('{{');
  });

  it('a try page handoff token carries the change the same way; a bad one is ignored', async () => {
    const restore = snapshotEnv('JWT_SECRET');
    process.env.JWT_SECRET = 'from-template-test-secret';
    try {
      const { agentRepo } = setup();
      const service = await serviceWith(agentRepo);
      const handoff = sealHandoff({ templateId: 'ask-me-first', settings: { travelMinutes: 60 } });
      const { agent } = await service.createFromTemplate('ask-me-first', 'org-1', 'user-1', { handoff });
      expect(agent.instructions).toContain('travel time from landing to the first meeting is 60 minutes');

      const other = setup();
      const plain = await (await serviceWith(other.agentRepo)).createFromTemplate('ask-me-first', 'org-1', 'user-1', { handoff: 'forged-token-forged-token-forged-token-0123456789' });
      expect(plain.agent.instructions).toContain('is 30 minutes');
    } finally {
      restore();
    }
  });
});

describe('POST /agents/from-template is wired', () => {
  it('the controller routes it to createFromTemplate with a validated DTO', () => {
    const src = readFileSync(join(__dirname, '../agents.controller.ts'), 'utf8');
    expect(src).toMatch(/@Post\('from-template'\)[\s\S]{0,600}createFromTemplate\(\s*@Body\(ValidationPipe\) body: CreateFromTemplateDto/);
    expect(src).toContain('this.agentsService.createFromTemplate(body.templateId');
  });
});
