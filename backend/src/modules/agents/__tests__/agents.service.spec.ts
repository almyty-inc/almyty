import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { NotFoundException, BadRequestException, ForbiddenException, ConflictException } from '@nestjs/common';
import { getMetadataArgsStorage } from 'typeorm';
import { AgentsService, CreateAgentInput, UpdateAgentInput, AGENT_LIST_COLUMNS, MAX_INLINE_AGENT_VERSIONS, defaultAgentMode, nextAgentVersion } from '../agents.service';
import { AgentAuditService } from '../agent-audit.service';
import { AgentValidationHelper } from '../agent-validation.helper';
import { AgentReadinessService } from '../agent-readiness.service';
import { AccessPolicyService } from '../../../common/authorization/access-policy.service';
import { Agent, AgentStatus, AgentPipeline } from '../../../entities/agent.entity';
import { AgentExecution } from '../../../entities/agent-execution.entity';
import { Organization } from '../../../entities/organization.entity';
import { User } from '../../../entities/user.entity';
import { AgentChannelsService } from '../../agent-channels/agent-channels.service';
import { AGENT_SCHEDULE_SYNC } from '../agent-schedule-sync';

// ─── Helper factories ───────────────────────────────────────────────────────

function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  const org = new Organization();
  org.id = 'org-1';
  org.name = 'Test Org';
  org.slug = 'test-org';
  org.isActive = true;
  org.settings = {};
  return Object.assign(org, overrides);
}

function makeValidPipeline(overrides: Partial<AgentPipeline> = {}): AgentPipeline {
  return {
    nodes: [
      { id: 'input_1', type: 'input', config: {} },
      { id: 'llm_1', type: 'llm_call', config: {}, data: { providerId: 'p-1', userPromptTemplate: '{{input.message}}' } },
      { id: 'output_1', type: 'output', config: {}, data: { mapping: '{{nodes.llm_1.output}}' } },
    ],
    edges: [
      { id: 'e1', source: 'input_1', target: 'llm_1' },
      { id: 'e2', source: 'llm_1', target: 'output_1' },
    ],
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const agent = new Agent();
  agent.id = 'agent-1';
  agent.name = 'Test Agent';
  agent.description = 'A test agent';
  agent.organizationId = 'org-1';
  agent.status = AgentStatus.DRAFT;
  agent.version = '1.0.0';
  agent.pipeline = makeValidPipeline();
  agent.variables = {};
  agent.settings = {};
  agent.metadata = {};
  agent.totalExecutions = 0;
  agent.successfulExecutions = 0;
  agent.totalCost = 0;
  agent.averageExecutionTime = 0;
  agent.createdBy = 'user-1';
  agent.createdAt = new Date();
  agent.updatedAt = new Date();
  agent.incrementExecution = Agent.prototype.incrementExecution;
  agent.isActive = Agent.prototype.isActive;
  agent.getSuccessRate = Agent.prototype.getSuccessRate;
  return Object.assign(agent, overrides);
}

function makeQueryBuilder(returnAgents: Agent[] = [], total = 0) {
  const qb: any = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn().mockResolvedValue([returnAgents, total]),
  };
  return qb;
}

// ─── Test suite ─────────────────────────────────────────────────────────────

function makeUser(overrides: Partial<any> = {}): any {
  const user = new User();
  user.id = 'user-1';
  user.email = 'test@test.com';
  user.firstName = 'Test';
  user.lastName = 'User';
  user.passwordHash = 'hash';
  user.organizationMemberships = [];
  user.hasPermissionInOrganization = User.prototype.hasPermissionInOrganization;
  return Object.assign(user, overrides);
}

describe('AgentsService', () => {
  let service: AgentsService;
  let validation: AgentValidationHelper;
  let accessPolicy: any;

  let agentRepo: jest.Mocked<any>;
  let agentExecutionRepo: jest.Mocked<any>;
  let organizationRepo: jest.Mocked<any>;
  let userRepo: jest.Mocked<any>;

  let channels: { removeAllOf: jest.Mock };
  beforeEach(async () => {
    channels = { removeAllOf: jest.fn().mockResolvedValue({ channels: 0, gateways: 0 }) };
    agentRepo = {
      create: jest.fn(),
      save: jest.fn(),
      findOne: jest.fn(),
      find: jest.fn(),
      remove: jest.fn(),
      update: jest.fn(),
      createQueryBuilder: jest.fn(),
      // Lookups the save path makes through the manager (tools, providers):
      // every id asked about exists and is org-wide.
      manager: {
        getRepository: jest.fn(() => ({
          find: jest.fn(async (opts: any) => {
            const ids = opts?.where?.id?.value ?? [];
            return ids.map((id: string) => ({ id, organizationId: 'org-1', visibility: 'org', ownerUserId: null, createdBy: null }));
          }),
        })),
      },
    };

    agentExecutionRepo = {
      create: jest.fn(),
      save: jest.fn(),
      findAndCount: jest.fn(),
    };

    organizationRepo = {
      findOne: jest.fn(),
    };

    userRepo = {
      findOne: jest.fn(),
    };

    const mockAuditService = {
      log: jest.fn(),
      getAuditLog: jest.fn().mockResolvedValue([]),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AgentsService,
        { provide: getRepositoryToken(Agent), useValue: agentRepo },
        { provide: getRepositoryToken(AgentExecution), useValue: agentExecutionRepo },
        { provide: getRepositoryToken(Organization), useValue: organizationRepo },
        { provide: getRepositoryToken(User), useValue: userRepo },
        { provide: AgentAuditService, useValue: mockAuditService },
        AgentValidationHelper,
        { provide: AgentReadinessService, useValue: {
          assertReady: jest.fn(async (agent: Agent) => {
            if (agent.mode !== 'autonomous') new AgentValidationHelper().validatePipeline(agent.pipeline, agent.id);
          }),
          inspect: jest.fn().mockResolvedValue({ ready: true }),
        } },
        {
          provide: AccessPolicyService,
          useValue: {
            canAccess: jest.fn().mockResolvedValue({ allowed: true, reason: 'ok' }),
            applyListFilter: jest.fn().mockResolvedValue({ bypass: true, teamIds: [] }),
            assertCanScopeToTeam: jest.fn().mockResolvedValue(undefined),
          },
        },
        { provide: AgentChannelsService, useValue: channels },
        // The scheduler's job sync; agent-schedule-resync.spec.ts runs the real one.
        { provide: AGENT_SCHEDULE_SYNC, useValue: { syncSchedule: jest.fn(), removeSchedule: jest.fn() } },
      ],
    }).compile();

    service = module.get<AgentsService>(AgentsService);
    validation = module.get<AgentValidationHelper>(AgentValidationHelper);
    accessPolicy = module.get(AccessPolicyService);
  });

  afterEach(() => jest.clearAllMocks());

  // ── createAgent ───────────────────────────────────────────────────────────

  describe('createAgent', () => {
    const dto: CreateAgentInput = {
      name: 'My Agent',
      description: 'Test agent',
      pipeline: makeValidPipeline(),
    };

    it('should create an agent with valid pipeline and set status to draft', async () => {
      const org = makeOrganization();
      const agent = makeAgent({ name: dto.name });

      organizationRepo.findOne.mockResolvedValue(org);
      agentRepo.create.mockReturnValue(agent);
      agentRepo.save.mockResolvedValue(agent);

      const result = await service.createAgent(dto, 'org-1', 'user-1');

      expect(organizationRepo.findOne).toHaveBeenCalledWith({ where: { id: 'org-1' } });
      expect(agentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: dto.name,
          organizationId: 'org-1',
          status: AgentStatus.DRAFT,
          version: '1.0.0',
          createdBy: 'user-1',
        }),
      );
      expect(agentRepo.save).toHaveBeenCalledWith(agent);
      expect(result).toBe(agent);
    });

    it('starts a new agent autonomous when the request names no mode', async () => {
      organizationRepo.findOne.mockResolvedValue(makeOrganization());
      agentRepo.create.mockImplementation((row: any) => row);
      agentRepo.save.mockImplementation(async (row: any) => row);

      await service.createAgent({ name: 'Helper' }, 'org-1', 'user-1');

      expect(agentRepo.create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'autonomous' }));
    });

    it('keeps a request that brings a pipeline and no mode a workflow, and a named mode as named', async () => {
      expect(defaultAgentMode({ pipeline: makeValidPipeline() as any })).toBe('workflow');
      expect(defaultAgentMode({ pipeline: { nodes: [] } })).toBe('autonomous');
      expect(defaultAgentMode({})).toBe('autonomous');
      expect(defaultAgentMode({ mode: 'workflow' })).toBe('workflow');
      expect(defaultAgentMode({ mode: 'autonomous', pipeline: makeValidPipeline() as any })).toBe('autonomous');
    });

    it('the agents table defaults to autonomous too', () => {
      const column = getMetadataArgsStorage().columns.find((c) => c.target === Agent && c.propertyName === 'mode');
      expect(column?.options.default).toBe('autonomous');
    });

    it('should throw NotFoundException when organization is not found', async () => {
      organizationRepo.findOne.mockResolvedValue(null);

      await expect(service.createAgent(dto, 'org-missing', 'user-1'))
        .rejects.toThrow(NotFoundException);
    });

    it('should reject pipeline with no input node', async () => {
      const org = makeOrganization();
      organizationRepo.findOne.mockResolvedValue(org);

      const badDto: CreateAgentInput = {
        name: 'Bad Agent',
        pipeline: {
          nodes: [
            { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [{ id: 'e1', source: 'llm_1', target: 'output_1' }],
        },
      };

      await expect(service.createAgent(badDto, 'org-1', 'user-1'))
        .rejects.toThrow(BadRequestException);
    });

    it('should reject pipeline with cycles', async () => {
      const org = makeOrganization();
      organizationRepo.findOne.mockResolvedValue(org);

      const cyclicDto: CreateAgentInput = {
        name: 'Cyclic Agent',
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', config: {} },
            { id: 'a', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
            { id: 'b', type: 'transform', config: {} },
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'a' },
            { id: 'e2', source: 'a', target: 'b' },
            { id: 'e3', source: 'b', target: 'a' }, // cycle
            { id: 'e4', source: 'b', target: 'output_1' },
          ],
        },
      };

      await expect(service.createAgent(cyclicDto, 'org-1', 'user-1'))
        .rejects.toThrow(BadRequestException);
    });

    it('should reject pipeline with invalid edges referencing non-existent nodes', async () => {
      const org = makeOrganization();
      organizationRepo.findOne.mockResolvedValue(org);

      const badEdgeDto: CreateAgentInput = {
        name: 'Bad Edge Agent',
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', config: {} },
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'ghost_node' },
          ],
        },
      };

      await expect(service.createAgent(badEdgeDto, 'org-1', 'user-1'))
        .rejects.toThrow(BadRequestException);
    });

    it('persists visibility="team" + teamId from the dashboard VisibilityField', async () => {
      const org = makeOrganization();
      const agent = makeAgent();
      organizationRepo.findOne.mockResolvedValue(org);
      agentRepo.create.mockReturnValue(agent);
      agentRepo.save.mockResolvedValue(agent);

      await service.createAgent(
        { ...dto, visibility: 'team', teamId: 'team-uuid-1' },
        'org-1',
        'user-1',
      );

      expect(agentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: 'team',
          teamId: 'team-uuid-1',
        }),
      );
    });

    it('defaults visibility to "org" and nulls teamId when not provided', async () => {
      const org = makeOrganization();
      const agent = makeAgent();
      organizationRepo.findOne.mockResolvedValue(org);
      agentRepo.create.mockReturnValue(agent);
      agentRepo.save.mockResolvedValue(agent);

      await service.createAgent(dto, 'org-1', 'user-1');

      expect(agentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: 'org',
          teamId: null,
        }),
      );
    });

    it('drops a stray teamId when visibility="org"', async () => {
      const org = makeOrganization();
      const agent = makeAgent();
      organizationRepo.findOne.mockResolvedValue(org);
      agentRepo.create.mockReturnValue(agent);
      agentRepo.save.mockResolvedValue(agent);

      await service.createAgent(
        { ...dto, visibility: 'org', teamId: 'should-be-dropped' as any },
        'org-1',
        'user-1',
      );

      expect(agentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          visibility: 'org',
          teamId: null,
        }),
      );
    });
  });

  // ── updateAgent ───────────────────────────────────────────────────────────

  describe('updateAgent', () => {
    it('should update name and description', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockResolvedValue({ ...agent, name: 'Updated', description: 'New desc' });

      const updateDto: UpdateAgentInput = { name: 'Updated', description: 'New desc' };
      const result = await service.updateAgent('agent-1', updateDto, 'org-1');

      expect(agentRepo.findOne).toHaveBeenCalledWith({ where: { id: 'agent-1', organizationId: 'org-1' } });
      expect(agentRepo.save).toHaveBeenCalled();
      expect(result.name).toBe('Updated');
    });

    it('flips visibility from org to team and stores teamId', async () => {
      const agent: any = makeAgent({ visibility: 'org', teamId: null } as any);
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      await service.updateAgent('agent-1', { visibility: 'team', teamId: 'team-uuid' }, 'org-1');

      expect(agent.visibility).toBe('team');
      expect(agent.teamId).toBe('team-uuid');
    });

    it('flips visibility from team back to org and clears the dangling teamId', async () => {
      const agent: any = makeAgent({ visibility: 'team', teamId: 'team-old' } as any);
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      await service.updateAgent('agent-1', { visibility: 'org' }, 'org-1');

      expect(agent.visibility).toBe('org');
      expect(agent.teamId).toBeNull();
    });

    it('should auto-save version snapshot on pipeline change', async () => {
      const agent = makeAgent({
        pipeline: makeValidPipeline(),
        version: '1.0.0',
        metadata: {},
      });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const newPipeline = makeValidPipeline();
      const updateDto: UpdateAgentInput = { pipeline: newPipeline };
      const result = await service.updateAgent('agent-1', updateDto, 'org-1');

      // Should have saved version snapshot in metadata
      expect(result.metadata.versions).toBeDefined();
      expect(result.metadata.versions).toHaveLength(1);
      expect(result.metadata.versions[0].version).toBe('1.0.0');
      expect(result.metadata.versions[0].changelog).toContain('Auto-saved');
    });

    it('does not let the auto-snapshot history grow past MAX_INLINE_AGENT_VERSIONS across repeated edits', async () => {
      const agent = makeAgent({
        pipeline: makeValidPipeline(),
        version: '1.0.0',
        metadata: {},
      });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      // Edit the pipeline far more times than the cap allows.
      for (let i = 0; i < MAX_INLINE_AGENT_VERSIONS * 3; i++) {
        await service.updateAgent('agent-1', { pipeline: makeValidPipeline() }, 'org-1');
      }

      expect(agent.metadata.versions).toHaveLength(MAX_INLINE_AGENT_VERSIONS);
    });

    it('should throw NotFoundException when agent does not exist', async () => {
      agentRepo.findOne.mockResolvedValue(null);

      await expect(service.updateAgent('missing', { name: 'X' }, 'org-1'))
        .rejects.toThrow(NotFoundException);
    });

    it('should validate new pipeline on update', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);

      const badPipeline: AgentPipeline = {
        nodes: [
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
        ],
        edges: [],
      };

      await expect(service.updateAgent('agent-1', { pipeline: badPipeline }, 'org-1'))
        .rejects.toThrow(BadRequestException);
    });
  });

  // ── getAgent ──────────────────────────────────────────────────────────────

  describe('getAgent', () => {
    it('should return agent by id and organizationId', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.getAgent('agent-1', 'org-1');

      expect(agentRepo.findOne).toHaveBeenCalledWith({ where: { id: 'agent-1', organizationId: 'org-1' } });
      expect(result).toBe(agent);
    });

    it('should throw NotFoundException when agent is not found', async () => {
      agentRepo.findOne.mockResolvedValue(null);

      await expect(service.getAgent('missing', 'org-1'))
        .rejects.toThrow(NotFoundException);
    });
  });

  // ── deleteAgent ───────────────────────────────────────────────────────────

  describe('deleteAgent', () => {
    it('should remove the agent', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.remove.mockResolvedValue(agent);

      await service.deleteAgent('agent-1', 'org-1');

      expect(agentRepo.remove).toHaveBeenCalledWith(agent);
    });

    it('should throw NotFoundException if agent does not exist', async () => {
      agentRepo.findOne.mockResolvedValue(null);

      await expect(service.deleteAgent('missing', 'org-1'))
        .rejects.toThrow(NotFoundException);
    });

    // Its channels used to stay behind: their gateways kept the web chat
    // address taken and answered a message with a 500.
    it('deletes its channels and their gateways first, while they still point at it', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);
      const order: string[] = [];
      channels.removeAllOf.mockImplementation(async () => {
        order.push('channels');
        return { channels: 2, gateways: 2 };
      });
      agentRepo.remove.mockImplementation(async () => {
        order.push('agent');
        return agent;
      });

      await service.deleteAgent('agent-1', 'org-1', 'user-1');

      expect(channels.removeAllOf).toHaveBeenCalledWith('org-1', 'agent-1', 'user-1');
      expect(order).toEqual(['channels', 'agent']);
    });

    it('keeps the agent when its channels could not be deleted', async () => {
      agentRepo.findOne.mockResolvedValue(makeAgent());
      channels.removeAllOf.mockRejectedValue(new Error('storage down'));

      await expect(service.deleteAgent('agent-1', 'org-1', 'user-1')).rejects.toThrow('storage down');
      expect(agentRepo.remove).not.toHaveBeenCalled();
    });
  });

  // ── Permission checks ────────────────────────────────────────────────────

  describe('agent permissions', () => {
    it('should allow the creator (member) to update their own agent', async () => {
      const agent = makeAgent({ createdBy: 'user-1' });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      // user-1 is the creator, no need to check role
      const result = await service.updateAgent('agent-1', { name: 'Updated' }, 'org-1', 'user-1');
      expect(result.name).toBe('Updated');
    });

    it('should allow admin to update any agent', async () => {
      const agent = makeAgent({ createdBy: 'other-user' });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const adminUser = makeUser({
        id: 'admin-user',
        organizationMemberships: [{
          organizationId: 'org-1',
          role: 'admin',
        }],
      });
      userRepo.findOne.mockResolvedValue(adminUser);

      const result = await service.updateAgent('agent-1', { name: 'Updated' }, 'org-1', 'admin-user');
      expect(result.name).toBe('Updated');
    });

    it('should reject a member trying to update another user\'s agent', async () => {
      const agent = makeAgent({ createdBy: 'other-user' });
      agentRepo.findOne.mockResolvedValue(agent);

      const memberUser = makeUser({
        id: 'member-user',
        organizationMemberships: [{
          organizationId: 'org-1',
          role: 'member',
        }],
      });
      userRepo.findOne.mockResolvedValue(memberUser);
      // Readable, not manageable: the manage decision is the one that says no.
      accessPolicy.canAccess.mockImplementation(async (_u: any, _r: any, action: string) =>
        action === 'manage' ? { allowed: false, reason: 'denied' } : { allowed: true, reason: 'ok' });

      await expect(service.updateAgent('agent-1', { name: 'Nope' }, 'org-1', 'member-user'))
        .rejects.toThrow(ForbiddenException);
    });

    it('should allow the creator to delete their own agent', async () => {
      const agent = makeAgent({ createdBy: 'user-1' });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.remove.mockResolvedValue(agent);

      await service.deleteAgent('agent-1', 'org-1', 'user-1');
      expect(agentRepo.remove).toHaveBeenCalledWith(agent);
    });

    it('should allow admin to delete any agent', async () => {
      const agent = makeAgent({ createdBy: 'other-user' });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.remove.mockResolvedValue(agent);

      const adminUser = makeUser({
        id: 'admin-user',
        organizationMemberships: [{
          organizationId: 'org-1',
          role: 'admin',
        }],
      });
      userRepo.findOne.mockResolvedValue(adminUser);

      await service.deleteAgent('agent-1', 'org-1', 'admin-user');
      expect(agentRepo.remove).toHaveBeenCalledWith(agent);
    });

    it('should reject a member trying to delete another user\'s agent', async () => {
      const agent = makeAgent({ createdBy: 'other-user' });
      agentRepo.findOne.mockResolvedValue(agent);

      const memberUser = makeUser({
        id: 'member-user',
        organizationMemberships: [{
          organizationId: 'org-1',
          role: 'member',
        }],
      });
      userRepo.findOne.mockResolvedValue(memberUser);
      // Readable, not manageable: the manage decision is the one that says no.
      accessPolicy.canAccess.mockImplementation(async (_u: any, _r: any, action: string) =>
        action === 'manage' ? { allowed: false, reason: 'denied' } : { allowed: true, reason: 'ok' });

      await expect(service.deleteAgent('agent-1', 'org-1', 'member-user'))
        .rejects.toThrow(ForbiddenException);
    });

    it('should allow owner to update any agent', async () => {
      const agent = makeAgent({ createdBy: 'someone-else' });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const ownerUser = makeUser({
        id: 'owner-user',
        organizationMemberships: [{
          organizationId: 'org-1',
          role: 'owner',
        }],
      });
      userRepo.findOne.mockResolvedValue(ownerUser);

      const result = await service.updateAgent('agent-1', { name: 'Owner Updated' }, 'org-1', 'owner-user');
      expect(result.name).toBe('Owner Updated');
    });
  });

  // ── activateAgent ─────────────────────────────────────────────────────────

  describe('getReadiness', () => {
    it('does not inspect a team-scoped agent the caller cannot read', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);
      accessPolicy.canAccess.mockResolvedValue({ allowed: false, reason: 'Not on this team' });
      const inspect = jest.fn();
      (service as any).readiness = { inspect };
      // The same 404 a missing agent gets: a 403 would confirm it exists.
      await expect(service.getReadiness('agent-1', 'org-1', 'other')).rejects.toThrow(NotFoundException);
      expect(inspect).not.toHaveBeenCalled();
    });

    it('checks org-scoped setup using the authenticated caller', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);
      const inspect = jest.fn().mockResolvedValue({ ready: false, message: 'No model' });
      (service as any).readiness = { inspect };
      await expect(service.getReadiness('agent-1', 'org-1', 'user-1')).resolves.toEqual({ ready: false, message: 'No model' });
      expect(inspect).toHaveBeenCalledWith(agent, 'user-1');
    });
  });

  describe('activateAgent', () => {
    it('does not activate or persist an agent whose model setup is incomplete', async () => {
      const agent = makeAgent({ settings: { execution: { strategyKey: 'single' } } });
      agentRepo.findOne.mockResolvedValue(agent);
      const readiness = { assertReady: jest.fn().mockRejectedValue(new BadRequestException('Role "principal" needs a model')) };
      (service as any).readiness = readiness;

      await expect(service.activateAgent('agent-1', 'org-1')).rejects.toThrow('needs a model');
      expect(agent.status).toBe(AgentStatus.DRAFT);
      expect(agentRepo.save).not.toHaveBeenCalled();
    });

    it('should set status to active', async () => {
      const agent = makeAgent();
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const result = await service.activateAgent('agent-1', 'org-1');

      expect(result.status).toBe(AgentStatus.ACTIVE);
      expect(agentRepo.save).toHaveBeenCalled();
    });

    it('should validate pipeline before activating', async () => {
      const agent = makeAgent({
        pipeline: {
          nodes: [{ id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } }],
          edges: [],
        },
      });
      agentRepo.findOne.mockResolvedValue(agent);

      await expect(service.activateAgent('agent-1', 'org-1'))
        .rejects.toThrow(BadRequestException);
    });

    it('activates an autonomous agent even with an empty pipeline', async () => {
      const agent = makeAgent({
        mode: 'autonomous' as any,
        pipeline: { nodes: [], edges: [] },
      });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const result = await service.activateAgent('agent-1', 'org-1');

      expect(result.status).toBe(AgentStatus.ACTIVE);
    });
  });

  // ── deactivateAgent ───────────────────────────────────────────────────────

  describe('deactivateAgent', () => {
    it('should set status to inactive', async () => {
      const agent = makeAgent({ status: AgentStatus.ACTIVE });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const result = await service.deactivateAgent('agent-1', 'org-1');

      expect(result.status).toBe(AgentStatus.INACTIVE);
      expect(agentRepo.save).toHaveBeenCalled();
    });
  });

  // ── Pipeline validation ───────────────────────────────────────────────────

  describe('validatePipeline', () => {
    it('should reject pipeline with no output node', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'llm_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow('at least 1 output node');
    });

    // Two output nodes that can both run made the run's answer order-dependent:
    // the engine assigns finalOutput as it walks a layer's results, so the last
    // one written wins, and "last" is wherever the nodes happen to sit in the
    // persisted pipeline JSON.
    it('should reject two output nodes that can both run, and say why', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'output_1', type: 'output', config: {} },
          { id: 'output_2', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'llm_1' },
          { id: 'e2', source: 'llm_1', target: 'output_1' },
          { id: 'e3', source: 'llm_1', target: 'output_2' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      // The refusal has to name them and say what goes wrong, or it reads as
      // an arbitrary rule.
      expect(() => validation.validatePipeline(pipeline)).toThrow(/'output_1' and 'output_2'/);
      expect(() => validation.validatePipeline(pipeline)).toThrow(/can both run in the same execution/);
      expect(() => validation.validatePipeline(pipeline)).toThrow(/order the nodes happen to be stored in/);
    });

    it('should reject two output nodes on the same branch of a condition', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'cond_1', type: 'condition', config: {}, data: { expression: '{{input.flag}}' } },
          { id: 'llm_true', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'llm_false', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'output_1', type: 'output', config: {} },
          { id: 'output_2', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'cond_1' },
          { id: 'e2', source: 'cond_1', target: 'llm_true', sourceHandle: 'true' },
          { id: 'e3', source: 'cond_1', target: 'llm_false', sourceHandle: 'false' },
          // Both outputs hang off the SAME branch, so both run together.
          { id: 'e4', source: 'llm_true', target: 'output_1' },
          { id: 'e5', source: 'llm_true', target: 'output_2' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(/can both run in the same execution/);
    });

    it('should reject condition node with wrong number of outgoing edges', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'cond_1', type: 'condition', config: {}, data: { expression: '{{input.flag}}' } },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'cond_1' },
          { id: 'e2', source: 'cond_1', target: 'llm_1', sourceHandle: 'true' },
          // Missing 'false' edge
          { id: 'e3', source: 'llm_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow('exactly 2 outgoing edges');
    });

    it('should reject merge node with fewer than 2 incoming edges', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'merge_1', type: 'merge', config: {} },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'llm_1' },
          { id: 'e2', source: 'llm_1', target: 'merge_1' }, // only 1 incoming
          { id: 'e3', source: 'merge_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow('at least 2 incoming edges');
    });

    it('should reject pipeline with null/undefined', () => {
      expect(() => validation.validatePipeline(null as any)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(undefined as any)).toThrow(BadRequestException);
    });

    it('should reject pipeline where nodes or edges are not arrays', () => {
      expect(() => validation.validatePipeline({ nodes: 'bad', edges: [] } as any))
        .toThrow(BadRequestException);
    });

    it('should reject a pipeline where the output node is not reachable from the input', () => {
      // Input connects to llm_1 -> dead_end (no path to output). output_1
      // is a disconnected island. Previously this passed validation and the
      // engine ran to "success" with no output captured.
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'dead_end', type: 'transform', config: {}, data: { expression: 'x' } },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'llm_1' },
          { id: 'e2', source: 'llm_1', target: 'dead_end' },
          // output_1 has no incoming edges at all
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow(/not reachable/);
    });

    it('should reject a pipeline with an output node nothing can reach', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'output_1', type: 'output', config: {} },
          { id: 'output_2', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'llm_1' },
          { id: 'e2', source: 'llm_1', target: 'output_1' },
        ],
      };

      // This used to pass, on the reasoning that one reachable output is
      // enough. But an output node no edge reaches never runs and never
      // becomes the answer -- it is a node someone drew and forgot, and
      // the only thing it can do is confuse whoever opens the graph next.
      // The legitimate two-output shape is two outputs on opposite branches
      // of a condition, which is reachable and is covered below.
      expect(() => validation.validatePipeline(pipeline)).toThrow(
        /Node\(s\) 'output_2' are not reachable from the input node 'input_1'/,
      );
    });

    it('should reject pipeline with duplicate node IDs', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'input_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } }, // duplicate
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
    });

    it('should reject parallel node with fewer than 2 outgoing edges', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'par_1', type: 'parallel', config: {} },
          { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'llm_2', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'merge_1', type: 'merge', config: {} },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'par_1' },
          { id: 'e2', source: 'par_1', target: 'llm_1' }, // only 1 outgoing
          { id: 'e3', source: 'llm_1', target: 'merge_1' },
          { id: 'e4', source: 'llm_2', target: 'merge_1' },
          { id: 'e5', source: 'merge_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow('at least 2 outgoing edges');
    });

    it('should reject verify node with no checkers', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'verify_1', type: 'verify', config: { checkers: [] } },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'verify_1' },
          { id: 'e2', source: 'verify_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow(/non-empty 'checkers'/);
    });

    it('should reject verify checker missing a providerId', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'verify_1', type: 'verify', config: { checkers: [{ model: 'm' }] } },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'verify_1' },
          { id: 'e2', source: 'verify_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow(/must have a 'providerId'/);
    });

    it('should reject verify node with an invalid policy', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          {
            id: 'verify_1',
            type: 'verify',
            config: { checkers: [{ providerId: 'p1' }], policy: 'sometimes' },
          },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'verify_1' },
          { id: 'e2', source: 'verify_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline)).toThrow(/invalid policy/);
    });

    it('should accept a valid verify node with checkers and a known policy', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          {
            id: 'verify_1',
            type: 'verify',
            config: {
              checkers: [
                { providerId: 'p1', model: 'm1' },
                { providerId: 'p2', model: 'm2' },
              ],
              policy: 'any_fail_blocks',
            },
          },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'verify_1' },
          { id: 'e2', source: 'verify_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).not.toThrow();
    });

    it('should accept a valid pipeline with condition branching', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'cond_1', type: 'condition', config: {}, data: { expression: '{{input.flag}}' } },
          { id: 'llm_true', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'llm_false', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
          { id: 'output_1', type: 'output', config: {} },
          { id: 'output_2', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'cond_1' },
          { id: 'e2', source: 'cond_1', target: 'llm_true', sourceHandle: 'true' },
          { id: 'e3', source: 'cond_1', target: 'llm_false', sourceHandle: 'false' },
          { id: 'e4', source: 'llm_true', target: 'output_1' },
          { id: 'e5', source: 'llm_false', target: 'output_2' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline)).not.toThrow();
    });

    it('should reject sub_agent node referencing itself', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'sub_1', type: 'sub_agent', config: {}, data: { agentId: 'self-agent' } },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'sub_1' },
          { id: 'e2', source: 'sub_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline, 'self-agent'))
        .toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline, 'self-agent'))
        .toThrow('self-recursion');
    });

    it('should reject tool_call node without toolId', () => {
      const pipeline: AgentPipeline = {
        nodes: [
          { id: 'input_1', type: 'input', config: {} },
          { id: 'tool_1', type: 'tool_call', config: {}, data: {} },
          { id: 'output_1', type: 'output', config: {} },
        ],
        edges: [
          { id: 'e1', source: 'input_1', target: 'tool_1' },
          { id: 'e2', source: 'tool_1', target: 'output_1' },
        ],
      };

      expect(() => validation.validatePipeline(pipeline))
        .toThrow(BadRequestException);
      expect(() => validation.validatePipeline(pipeline))
        .toThrow('toolId');
    });
  });

  // ── findByName ────────────────────────────────────────────────────────────

  describe('findByName', () => {
    it('should find agent by name and organizationId, never another member\'s private agent', async () => {
      const agent = makeAgent();
      const qb = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(agent) };
      agentRepo.createQueryBuilder = jest.fn().mockReturnValue(qb);

      const result = await service.findByName('Test Agent', 'org-1', 'user-1');

      expect(qb.where).toHaveBeenCalledWith('agent.organizationId = :organizationId', { organizationId: 'org-1' });
      expect(qb.andWhere).toHaveBeenCalledWith('agent.name = :name', { name: 'Test Agent' });
      expect(qb.andWhere).toHaveBeenCalledWith(
        `(agent.visibility IS DISTINCT FROM 'private' OR agent."createdBy" = :_me)`,
        { _me: 'user-1' },
      );
      expect(result).toBe(agent);
    });

    it('should return null when agent is not found', async () => {
      agentRepo.findOne.mockResolvedValue(null);
      const qb = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(null) };
      agentRepo.createQueryBuilder = jest.fn().mockReturnValue(qb);

      const result = await service.findByName('Nonexistent', 'org-1');
      expect(result).toBeNull();
    });
  });

  // ── getTemplates ──────────────────────────────────────────────────────────

  describe('getTemplates', () => {
    it('should return the 4 workflow templates and the 3 launch examples', () => {
      const templates = service.getTemplates();

      expect(templates).toHaveLength(7);
      expect(templates.filter((t) => t.launchExample).map((t) => t.id)).toEqual([
        'ask-me-first',
        'get-another-opinion',
        'let-someone-else-use-it',
      ]);
    });

    it('should return templates with required fields', () => {
      const templates = service.getTemplates();

      for (const tpl of templates) {
        expect(tpl.id).toBeDefined();
        expect(tpl.name).toBeDefined();
        expect(tpl.description).toBeDefined();
        expect(tpl.category).toBeDefined();
        expect(tpl.pipeline).toBeDefined();
        expect(tpl.pipeline.nodes).toBeDefined();
        expect(tpl.pipeline.edges).toBeDefined();
      }
    });

    it('should include simple-chat and tool-augmented templates', () => {
      const templates = service.getTemplates();
      const ids = templates.map(t => t.id);

      expect(ids).toContain('simple-chat');
      expect(ids).toContain('tool-augmented');
      expect(ids).toContain('multi-llm-consensus');
      expect(ids).toContain('research-agent');
    });
  });

  // ── exportAgent ───────────────────────────────────────────────────────────

  describe('exportAgent', () => {
    it('should return portable JSON with agent data', async () => {
      const agent = makeAgent({
        name: 'Export Agent',
        description: 'For export',
        version: '2.0.0',
        variables: { key: 'val' },
        settings: { timeout: 5000 },
      });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.exportAgent('agent-1', 'org-1');

      expect(result.name).toBe('Export Agent');
      expect(result.description).toBe('For export');
      expect(result.version).toBe('2.0.0');
      expect(result.pipeline).toBeDefined();
      expect(result.variables).toEqual({ key: 'val' });
      expect(result.settings).toEqual({ timeout: 5000 });
      expect(result.exportedAt).toBeDefined();
      expect(result.exportVersion).toBe('1.0');
    });

    it('should throw NotFoundException for missing agent', async () => {
      agentRepo.findOne.mockResolvedValue(null);

      await expect(service.exportAgent('missing', 'org-1'))
        .rejects.toThrow(NotFoundException);
    });
  });

  // ── estimateCost ──────────────────────────────────────────────────────────

  describe('estimateCost', () => {
    it('should count llm_call nodes and LLM-backed merge strategies only', async () => {
      // A merge with strategy `best_of_n` uses a judge LLM call and should
      // count. A merge without a strategy (defaults to first_response) is
      // pure bookkeeping and should NOT count. Previously all merges were
      // counted as LLM calls regardless of strategy.
      const agent = makeAgent({
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', config: {} },
            { id: 'llm_1', type: 'llm_call', config: {}, data: { model: 'claude-3-sonnet', providerType: 'anthropic' } },
            { id: 'llm_2', type: 'llm_call', config: {}, data: { model: 'gpt-4', providerType: 'openai' } },
            { id: 'tool_1', type: 'tool_call', config: {}, data: { toolId: 't-1' } },
            { id: 'merge_judge', type: 'merge', config: {}, data: { strategy: 'best_of_n' } },
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'llm_1' },
            { id: 'e2', source: 'input_1', target: 'llm_2' },
            { id: 'e3', source: 'llm_1', target: 'merge_judge' },
            { id: 'e4', source: 'llm_2', target: 'merge_judge' },
            { id: 'e5', source: 'merge_judge', target: 'tool_1' },
            { id: 'e6', source: 'tool_1', target: 'output_1' },
          ],
        },
      });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.estimateCost('agent-1', 'org-1');

      // llm_call x2 + merge with best_of_n x1 = 3 LLM calls
      expect(result.estimatedLlmCalls).toBe(3);
      expect(result.estimatedToolCalls).toBe(1);
      expect(result.nodeCount).toBe(6);
      expect(result.edgeCount).toBe(6);
      expect(result.estimatedCostRange).toBeDefined();
      // sonnet: 1-4, gpt-4: 3-8, merge (unknown): 1-5, tool: 0.1
      expect(result.estimatedCostRange.low).toBe(5.1);
      expect(result.estimatedCostRange.high).toBe(17.1);
    });

    it('should NOT count non-LLM merge strategies (first_response, concatenate) as LLM calls', async () => {
      const agent = makeAgent({
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', config: {} },
            { id: 'llm_1', type: 'llm_call', config: {}, data: { model: 'claude-3-sonnet' } },
            { id: 'llm_2', type: 'llm_call', config: {}, data: { model: 'claude-3-sonnet' } },
            { id: 'merge_first', type: 'merge', config: {}, data: { strategy: 'first_response' } },
            { id: 'merge_concat', type: 'merge', config: {}, data: { strategy: 'concatenate' } },
            { id: 'merge_default', type: 'merge', config: {} }, // no strategy
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'llm_1' },
            { id: 'e2', source: 'input_1', target: 'llm_2' },
            { id: 'e3', source: 'llm_1', target: 'merge_first' },
            { id: 'e4', source: 'llm_2', target: 'merge_first' },
            { id: 'e5', source: 'merge_first', target: 'merge_concat' },
            { id: 'e6', source: 'merge_first', target: 'merge_default' },
            { id: 'e7', source: 'merge_concat', target: 'output_1' },
            { id: 'e8', source: 'merge_default', target: 'output_1' },
          ],
        },
      });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.estimateCost('agent-1', 'org-1');

      // Only the 2 llm_call nodes count — 3 merges are all non-LLM strategies.
      expect(result.estimatedLlmCalls).toBe(2);
    });

    it('should use provider-type fallback for nodes without model', async () => {
      const agent = makeAgent({
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', config: {} },
            { id: 'llm_1', type: 'llm_call', config: {}, data: { providerType: 'anthropic' } },
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'llm_1' },
            { id: 'e2', source: 'llm_1', target: 'output_1' },
          ],
        },
      });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.estimateCost('agent-1', 'org-1');

      expect(result.estimatedLlmCalls).toBe(1);
      // anthropic fallback: 2-4 cents
      expect(result.estimatedCostRange.low).toBe(2);
      expect(result.estimatedCostRange.high).toBe(4);
    });

    it('should detect parallel execution', async () => {
      const agent = makeAgent({
        pipeline: {
          nodes: [
            { id: 'input_1', type: 'input', config: {} },
            { id: 'par_1', type: 'parallel', config: {} },
            { id: 'llm_1', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
            { id: 'llm_2', type: 'llm_call', config: { userPromptTemplate: '{{input.message}}' } },
            { id: 'merge_1', type: 'merge', config: {} },
            { id: 'output_1', type: 'output', config: {} },
          ],
          edges: [
            { id: 'e1', source: 'input_1', target: 'par_1' },
            { id: 'e2', source: 'par_1', target: 'llm_1' },
            { id: 'e3', source: 'par_1', target: 'llm_2' },
            { id: 'e4', source: 'llm_1', target: 'merge_1' },
            { id: 'e5', source: 'llm_2', target: 'merge_1' },
            { id: 'e6', source: 'merge_1', target: 'output_1' },
          ],
        },
      });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.estimateCost('agent-1', 'org-1');

      expect(result.hasParallelExecution).toBe(true);
    });

    it('should report no parallel execution when there are no parallel nodes', async () => {
      const agent = makeAgent(); // uses makeValidPipeline (no parallel)
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.estimateCost('agent-1', 'org-1');

      expect(result.hasParallelExecution).toBe(false);
    });
  });

  // ── getAgents (paginated) ─────────────────────────────────────────────────

  describe('getAgents', () => {
    it('should return paginated results', async () => {
      const agents = [makeAgent()];
      const qb = makeQueryBuilder(agents, 1);
      agentRepo.createQueryBuilder.mockReturnValue(qb);

      const result = await service.getAgents({ organizationId: 'org-1', page: 1, limit: 20, caller: { id: 'user-1' } });

      expect(result.data).toEqual(agents);
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(20);
      expect(result.totalPages).toBe(1);
    });

    it('should apply search filter', async () => {
      const qb = makeQueryBuilder([], 0);
      agentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.getAgents({ organizationId: 'org-1', search: 'chat', caller: { id: 'user-1' } });

      expect(qb.andWhere).toHaveBeenCalledWith(
        '(agent.name ILIKE :search OR agent.description ILIKE :search)',
        { search: '%chat%' },
      );
    });

    it('should apply status filter', async () => {
      const qb = makeQueryBuilder([], 0);
      agentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.getAgents({ organizationId: 'org-1', status: AgentStatus.ACTIVE, caller: { id: 'user-1' } });

      expect(qb.andWhere).toHaveBeenCalledWith('agent.status = :status', { status: AgentStatus.ACTIVE });
    });

    it('lists only the agents that have every tool of an API, for the notice on the API page', async () => {
      const qb = makeQueryBuilder([], 0);
      agentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.getAgents({ organizationId: 'org-1', allToolsOfApi: 'api-9', caller: { id: 'user-1' } });

      expect(qb.andWhere).toHaveBeenCalledWith(`(agent."agentConfig"::jsonb -> 'apiIds') @> jsonb_build_array(CAST(:allToolsOfApi AS text))`, { allToolsOfApi: 'api-9' });
    });

    it('projects only the list columns and never pulls metadata (the inline version history)', async () => {
      const qb = makeQueryBuilder([], 0);
      agentRepo.createQueryBuilder.mockReturnValue(qb);

      await service.getAgents({ organizationId: 'org-1', caller: { id: 'user-1' } });

      expect(qb.select).toHaveBeenCalledTimes(1);
      const projected: string[] = qb.select.mock.calls[0][0];
      expect(Array.isArray(projected)).toBe(true);
      expect(projected).not.toContain('agent.metadata');
      expect(projected).toContain('agent.id');
      expect(projected).toContain('agent.pipeline');
      expect(projected).toEqual(AGENT_LIST_COLUMNS.map((c) => `agent.${c}`));
    });
  });

  // ── importAgent ───────────────────────────────────────────────────────────

  describe('importAgent', () => {
    it('should reject import data without pipeline', async () => {
      await expect(service.importAgent({}, 'org-1', 'user-1'))
        .rejects.toThrow(BadRequestException);
    });

    it('should create agent from import data with "(Imported)" suffix', async () => {
      const org = makeOrganization();
      const agent = makeAgent({ name: 'My Agent (Imported)' });
      organizationRepo.findOne.mockResolvedValue(org);
      agentRepo.create.mockReturnValue(agent);
      agentRepo.save.mockResolvedValue(agent);

      const importData = {
        name: 'My Agent',
        description: 'Imported agent',
        pipeline: makeValidPipeline(),
        variables: { key: 'val' },
        settings: {},
      };

      const result = await service.importAgent(importData, 'org-1', 'user-1');

      expect(agentRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'My Agent (Imported)',
        }),
      );
      expect(result).toBe(agent);
    });
  });

  // ── Version Management ────────────────────────────────────────────────────

  describe('saveVersion', () => {
    it('should save a version snapshot', async () => {
      const agent = makeAgent({ metadata: {} });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.update.mockResolvedValue({ affected: 1 });

      await service.saveVersion('agent-1', 'org-1', 'Initial version');

      expect(agentRepo.update).toHaveBeenCalledWith(
        'agent-1',
        expect.objectContaining({
          metadata: expect.objectContaining({
            versions: expect.arrayContaining([
              expect.objectContaining({
                version: '1.0.0',
                changelog: 'Initial version',
              }),
            ]),
          }),
        }),
      );
    });

    it('caps the retained snapshots at MAX_INLINE_AGENT_VERSIONS, keeping the newest', async () => {
      const existing = Array.from({ length: MAX_INLINE_AGENT_VERSIONS + 25 }, (_, i) => ({
        version: `0.0.${i}`,
        pipeline: makeValidPipeline(),
        savedAt: new Date(2026, 0, 1 + i).toISOString(),
        changelog: `v${i}`,
      }));
      const agent = makeAgent({ metadata: { versions: existing } });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.update.mockResolvedValue({ affected: 1 });

      await service.saveVersion('agent-1', 'org-1', 'newest');

      const written = agentRepo.update.mock.calls[0][1].metadata.versions;
      expect(written).toHaveLength(MAX_INLINE_AGENT_VERSIONS);
      // The just-pushed snapshot survives; the oldest ones are dropped.
      expect(written[written.length - 1].changelog).toBe('newest');
      expect(written.map((v: any) => v.changelog)).not.toContain('v0');
    });
  });

  describe('rollbackToVersion', () => {
    it('should rollback to a valid version index', async () => {
      const savedPipeline = makeValidPipeline();
      const agent = makeAgent({
        metadata: {
          versions: [
            { version: '0.9.0', pipeline: savedPipeline, savedAt: new Date().toISOString(), changelog: 'Old' },
          ],
        },
      });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const result = await service.rollbackToVersion('agent-1', 'org-1', 0);

      expect(result.pipeline).toEqual(savedPipeline);
      expect(result.version).toBe('0.9.0');
    });

    it('should throw BadRequestException for invalid version index', async () => {
      const agent = makeAgent({ metadata: { versions: [] } });
      agentRepo.findOne.mockResolvedValue(agent);

      await expect(service.rollbackToVersion('agent-1', 'org-1', 5))
        .rejects.toThrow(BadRequestException);
    });
  });

  describe('getVersionHistory', () => {
    it('should return version history from metadata', async () => {
      const versions = [
        { version: '1.0.0', pipeline: makeValidPipeline(), savedAt: '2026-01-01', changelog: 'First' },
      ];
      const agent = makeAgent({ metadata: { versions } });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.getVersionHistory('agent-1', 'org-1');

      expect(result).toEqual(versions);
    });

    it('should return empty array if no versions exist', async () => {
      const agent = makeAgent({ metadata: {} });
      agentRepo.findOne.mockResolvedValue(agent);

      const result = await service.getVersionHistory('agent-1', 'org-1');

      expect(result).toEqual([]);
    });
  });

  // ── getAgentExecutions ────────────────────────────────────────────────────

  describe('getAgentExecutions', () => {
    it('should return paginated execution history', async () => {
      const agent = makeAgent();
      const executions = [{ id: 'exec-1', agentId: 'agent-1' } as any];
      agentRepo.findOne.mockResolvedValue(agent);
      agentExecutionRepo.findAndCount.mockResolvedValue([executions, 1]);

      const result = await service.getAgentExecutions('agent-1', 'org-1', 1, 20);

      expect(result.data).toEqual(executions);
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.totalPages).toBe(1);
    });
  });

  // ── one name per agent in an organization ───────────────────────────────

  describe('agent names are unique in an organization', () => {
    const dto: CreateAgentInput = { name: 'Invoices', pipeline: makeValidPipeline() };

    it('refuses to create an agent with a name another agent has, whatever the case and spaces', async () => {
      organizationRepo.findOne.mockResolvedValue(makeOrganization());
      agentRepo.findOne.mockResolvedValue({ id: 'agent-2' });

      await expect(service.createAgent({ ...dto, name: ' invoices ' }, 'org-1', 'user-1')).rejects.toThrow(
        'That name is already in use in this organization; pick another.',
      );
      expect(agentRepo.save).not.toHaveBeenCalled();
    });

    it('says nothing about the agent holding the name, which may be someone else\'s private agent', async () => {
      organizationRepo.findOne.mockResolvedValue(makeOrganization());
      // The clash is another user's private agent.
      agentRepo.findOne.mockResolvedValue({ id: 'agent-9', name: 'Payroll', visibility: 'private', createdBy: 'user-2' });

      const refusal = await service.createAgent({ ...dto, name: 'Payroll' }, 'org-1', 'user-1').catch((e) => e);
      expect(refusal).toBeInstanceOf(ConflictException);
      const text = JSON.stringify(refusal.getResponse());
      for (const leak of ['Payroll', 'agent-9', 'user-2', 'private']) expect(text).not.toContain(leak);
      expect(agentRepo.save).not.toHaveBeenCalled();
    });

    it('creates an agent whose name is free, stored without surrounding spaces', async () => {
      organizationRepo.findOne.mockResolvedValue(makeOrganization());
      agentRepo.findOne.mockResolvedValue(null);
      agentRepo.create.mockImplementation((a: any) => a);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const saved = await service.createAgent({ ...dto, name: ' Invoices ' }, 'org-1', 'user-1');
      expect(saved.name).toBe('Invoices');
    });

    it('refuses to rename an agent to another agent\'s name', async () => {
      const agent = makeAgent({ name: 'Support' });
      agentRepo.findOne.mockResolvedValueOnce(agent).mockResolvedValueOnce({ id: 'agent-2' });

      await expect(service.updateAgent('agent-1', { name: 'Invoices' }, 'org-1')).rejects.toThrow(ConflictException);
      expect(agentRepo.save).not.toHaveBeenCalled();
    });

    it('lets an agent keep its own name, or change only its case', async () => {
      const agent = makeAgent({ name: 'Invoices' });
      agentRepo.findOne.mockResolvedValue(agent);
      agentRepo.save.mockImplementation((a: any) => Promise.resolve(a));

      const saved = await service.updateAgent('agent-1', { name: 'INVOICES' }, 'org-1');
      expect(saved.name).toBe('INVOICES');
    });

    it('answers a name taken in a race (the unique index) the same way', async () => {
      organizationRepo.findOne.mockResolvedValue(makeOrganization());
      agentRepo.findOne.mockResolvedValue(null);
      agentRepo.create.mockImplementation((a: any) => a);
      agentRepo.save.mockRejectedValue(Object.assign(new Error('duplicate key value violates unique constraint "IDX_agents_org_name_unique"'), { code: '23505', constraint: 'IDX_agents_org_name_unique' }));

      await expect(service.createAgent(dto, 'org-1', 'user-1')).rejects.toThrow(ConflictException);
    });

    it('gives a copy or an import the first free name', async () => {
      const taken = new Set(['invoices (copy)', 'invoices (copy) (2)']);
      agentRepo.findOne.mockImplementation(async (opts: any) => {
        const sql: string = opts.where.name.getSql('name');
        const wanted = String(opts.where.name.objectLiteralParameters.agentName).trim().toLowerCase();
        expect(sql).toContain('LOWER(TRIM(name))');
        return taken.has(wanted) ? { id: 'x' } : null;
      });

      await expect(service.freeAgentName('org-1', 'Invoices (Copy)')).resolves.toBe('Invoices (Copy) (3)');
      await expect(service.freeAgentName('org-1', 'Support (Copy)')).resolves.toBe('Support (Copy)');
    });
  });

  // ── the version label goes up with each edit ────────────────────────────

  describe('saving an edit bumps the version', () => {
    beforeEach(() => agentRepo.save.mockImplementation((a: any) => Promise.resolve(a)));

    it('raises the patch number when the pipeline changes', async () => {
      agentRepo.findOne.mockResolvedValue(makeAgent({ version: '1.0.0' }));
      const pipeline = makeValidPipeline();
      (pipeline.nodes[1] as any).data.userPromptTemplate = '{{input.invoices}}';

      const saved = await service.updateAgent('agent-1', { pipeline }, 'org-1');
      expect(saved.version).toBe('1.0.1');
    });

    it('raises it again on the next edit', async () => {
      agentRepo.findOne.mockResolvedValue(makeAgent({ version: '1.0.1', description: 'old' }));
      const saved = await service.updateAgent('agent-1', { description: 'new' }, 'org-1');
      expect(saved.version).toBe('1.0.2');
    });

    it('keeps it when the save changes nothing, even with keys in another order', async () => {
      const agent = makeAgent({ version: '1.0.3' });
      agentRepo.findOne.mockResolvedValue(agent);
      // What jsonb hands back has its keys in its own order; the builder sends them in its own.
      const resent = JSON.parse(JSON.stringify(agent.pipeline), (_k, v) =>
        v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v,
      );
      const saved = await service.updateAgent('agent-1', { name: agent.name, description: agent.description, pipeline: resent }, 'org-1');
      expect(saved.version).toBe('1.0.3');
    });

    it('keeps it for a status or sharing change, which is not an edit', async () => {
      agentRepo.findOne.mockResolvedValue(makeAgent({ version: '2.1.0', visibility: 'org' } as any));
      const saved = await service.updateAgent('agent-1', { status: AgentStatus.INACTIVE }, 'org-1');
      expect(saved.version).toBe('2.1.0');
    });

    it('takes the version a caller names', async () => {
      agentRepo.findOne.mockResolvedValue(makeAgent({ version: '1.0.0', description: 'old' }));
      const saved = await service.updateAgent('agent-1', { description: 'new', version: '2.0.0' }, 'org-1');
      expect(saved.version).toBe('2.0.0');
    });

    it('starts a label that is not major.minor.patch over at 1.0.1', () => {
      expect(nextAgentVersion('1.4.9')).toBe('1.4.10');
      expect(nextAgentVersion('v2')).toBe('1.0.1');
      expect(nextAgentVersion(undefined)).toBe('1.0.1');
    });
  });
});
