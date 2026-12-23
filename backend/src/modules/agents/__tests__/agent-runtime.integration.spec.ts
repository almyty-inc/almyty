import { ExecutionAccessService } from '../../../common/authorization/execution-access.service';
import { membershipFixture } from '../../../test/execution-access.fixture';

/** The real execution gate over an in-memory membership table the specs seed. */
const access = membershipFixture();
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bull';
import { NotFoundException, BadRequestException } from '@nestjs/common';
import { AgentRuntimeService } from '../agent-runtime.service';
import { AgentRuntimeBuilders } from '../agent-runtime-builders';
import { AgentCollaborationHelper } from '../agent-collaboration.helper';
import { AgentBuiltInToolsHelper } from '../agent-builtin-tools.helper';
import { ApprovalsService } from '../../approvals/approvals.service';
import { AgentRuntimeEventsHelper } from '../agent-runtime-events.helper';
import { AgentRuntimeMiscHelper } from '../agent-runtime-misc.helper';
import { AgentStepProcessor } from '../agent-step-processor';
import { AgentRun, AgentRunStatus, AgentMode } from '../../../entities/agent-run.entity';
import { Agent, AgentStatus } from '../../../entities/agent.entity';
import { Organization } from '../../../entities/organization.entity';
import { Tool } from '../../../entities/tool.entity';
import { Conversation } from '../../../entities/conversation.entity';
import { Message } from '../../../entities/message.entity';
import { LlmProvidersService } from '../../llm-providers/llm-providers.service';
import { ToolExecutorService } from '../../tools/tool-executor.service';
import { CanonicalMemoryService } from '../../memory/canonical/canonical-memory.service';
import { AuditLogService } from '../../audit-log/audit-log.service';
import { AuditAction, AuditResource } from '../../../entities/audit-log.entity';
import { AgentVerifierHelper } from '../agent-verifier.helper';
import * as checkerFindings from '../checker-findings';
import { AgentContextCompactor } from '../agent-context-compactor.helper';
import { AgentConstraintsService } from '../../agent-constraints/agent-constraints.service';
import { BudgetsService } from '../../budgets/budgets.service';

/**
 * Integration tests for AgentRuntimeService.
 *
 * Tests REAL runtime logic: startRun state initialization, limit checks,
 * processStep decisions, cancellation, sendInput, and pagination math.
 * Mocks: TypeORM repos and BullMQ queue.
 * Real: all service logic, state transitions, and error handling.
 */
describe('AgentRuntimeService (integration)', () => {
  let service: AgentRuntimeService;
  let runStore: AgentRun[];
  let agentStore: Agent[];
  let mockRunRepo: any;
  let mockAgentRepo: any;
  let mockToolRepo: any;
  let mockConversationRepo: any;
  let mockMessageRepo: any;
  let mockQueue: any;
  let messageStore: Message[];
  let llmService: any;
  let auditLog: any;

  const makeAgent = (overrides: Partial<Agent> = {}): Agent => {
    const agent = new Agent();
    Object.assign(agent, {
      id: 'agent-1',
      name: 'Test Agent',
      description: 'A test agent',
      organizationId: 'org-1',
      status: AgentStatus.ACTIVE,
      mode: 'autonomous',
      instructions: 'You are a helpful test agent.',
      toolIds: [],
      pipeline: { nodes: [], edges: [] },
      modelConfig: { providerId: 'provider-1', model: 'gpt-4', temperature: 0.7, maxTokens: 4096 },
      memoryConfig: { enabled: false },
      collaboration: null,
      ...overrides,
    });
    return agent;
  };

  beforeEach(async () => {
    runStore = [];
    agentStore = [makeAgent()];
    let runIdCounter = 0;

    mockRunRepo = {
      create: jest.fn().mockImplementation((data: Partial<AgentRun>) => {
        const run = new AgentRun();
        Object.assign(run, {
          id: `run-${++runIdCounter}`,
          totalCost: 0,
          totalTokens: 0,
          executionTime: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          workingMemory: {},
          ...data,
        });
        return run;
      }),
      save: jest.fn().mockImplementation((run: AgentRun) => {
        const existing = runStore.findIndex(r => r.id === run.id);
        if (existing >= 0) {
          runStore[existing] = run;
        } else {
          runStore.push(run);
        }
        return Promise.resolve(run);
      }),
      findOne: jest.fn().mockImplementation(({ where, relations }: any) => {
        const found = runStore.find(r => {
          if (where.id && r.id !== where.id) return false;
          if (where.organizationId && r.organizationId !== where.organizationId) return false;
          if (where.agentId && r.agentId !== where.agentId) return false;
          return true;
        });
        if (found && relations?.agent) {
          found.agent = agentStore.find(a => a.id === found.agentId) || null as any;
        }
        return Promise.resolve(found || null);
      }),
      findAndCount: jest.fn().mockImplementation(({ where, skip, take }: any) => {
        const filtered = runStore.filter(
          r => r.agentId === where.agentId && r.organizationId === where.organizationId,
        );
        const paged = filtered.slice(skip || 0, (skip || 0) + (take || 20));
        return Promise.resolve([paged, filtered.length]);
      }),
      findByIds: jest.fn().mockResolvedValue([]),
      // commitStep() guards step writes with a CAS via update(); findOne
      // returns the stored object by reference so mutations are already
      // visible — the mock just needs to report the row was updated.
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    // The commit writes the row and its run events in one transaction
    // (run-events.ts); the row write is this same update(). A step reads
    // its own progress back from the log first (run-resume.ts): none here.
    mockRunRepo.manager = {
      transaction: async (work: any) =>
        work({ getRepository: (entity: any) => (entity === AgentRun ? mockRunRepo : { insert: jest.fn().mockResolvedValue({}) }) }),
      getRepository: () => ({ find: jest.fn().mockResolvedValue([]) }),
    };

    // bumpAgentStats uses a queryBuilder chain for an atomic
    // UPDATE. The mock's chain resolves to {affected: 1} so the
    // runtime's best-effort stats update succeeds silently.
    const qbChain = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    mockAgentRepo = {
      findOne: jest.fn().mockImplementation(({ where }: any) => {
        const found = agentStore.find(
          a => a.id === where.id && a.organizationId === where.organizationId,
        );
        return Promise.resolve(found || null);
      }),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn().mockImplementation((agent: Agent) => Promise.resolve(agent)),
      createQueryBuilder: jest.fn().mockReturnValue(qbChain),
    };

    mockToolRepo = {
      find: jest.fn().mockResolvedValue([]),
      findByIds: jest.fn().mockResolvedValue([]),
    };

    messageStore = [];
    let convIdCounter = 0;
    mockConversationRepo = {
      save: jest.fn().mockImplementation((conv: Conversation) => {
        if (!conv.id) conv.id = `conv-${++convIdCounter}`;
        return Promise.resolve(conv);
      }),
    };
    mockMessageRepo = {
      save: jest.fn().mockImplementation((msg: Message) => {
        if (!msg.id) msg.id = `msg-${messageStore.length + 1}`;
        messageStore.push(msg);
        return Promise.resolve(msg);
      }),
      find: jest.fn().mockImplementation(({ where }: any) => {
        const filtered = messageStore.filter(m => m.conversationId === where?.conversationId);
        return Promise.resolve(filtered);
      }),
    };

    mockQueue = {
      add: jest.fn().mockResolvedValue({ id: 'job-1' }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ExecutionAccessService, useValue: access.executionAccess },
        AgentRuntimeService,
        AgentRuntimeBuilders,
        AgentCollaborationHelper,
        AgentBuiltInToolsHelper,
        AgentRuntimeEventsHelper,
        AgentRuntimeMiscHelper,
        AgentStepProcessor,
        AgentVerifierHelper,
        AgentContextCompactor,
        { provide: AgentConstraintsService, useValue: { listActiveRules: jest.fn().mockResolvedValue([]), recordFromRun: jest.fn().mockResolvedValue(null) } },
        { provide: BudgetsService, useValue: { enforceForRun: jest.fn().mockResolvedValue(undefined) } },
        { provide: 'ApprovalsService', useValue: { create: jest.fn().mockResolvedValue({ id: 'a-stub' }) } },
        { provide: ApprovalsService, useValue: { create: jest.fn().mockResolvedValue({ id: 'a-stub' }) } },
        {
          provide: getRepositoryToken(AgentRun),
          useValue: mockRunRepo,
        },
        {
          provide: getRepositoryToken(Agent),
          useValue: mockAgentRepo,
        },
        {
          provide: getRepositoryToken(Tool),
          useValue: mockToolRepo,
        },
        {
          provide: getRepositoryToken(Organization),
          useValue: {
            findOne: jest.fn().mockResolvedValue({ id: 'org-1', agentDefaults: null }),
          },
        },
        {
          provide: getRepositoryToken(Conversation),
          useValue: mockConversationRepo,
        },
        {
          provide: getRepositoryToken(Message),
          useValue: mockMessageRepo,
        },
        {
          provide: getQueueToken('agent-runtime'),
          useValue: mockQueue,
        },
        {
          provide: LlmProvidersService,
          useValue: {
            chat: jest.fn().mockResolvedValue({
              message: {
                role: 'assistant',
                content: 'Mock LLM response.',
                toolCalls: [],
                finishReason: 'stop',
              },
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
              cost: 0,
              model: 'gpt-4',
              conversationId: 'conversation-1',
              messageId: 'msg-1',
              responseTime: 100,
            }),
            chatStream: jest.fn().mockResolvedValue({
              message: {
                role: 'assistant',
                content: 'Mock LLM response.',
                toolCalls: [],
                finishReason: 'stop',
              },
              usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
              cost: 0,
              model: 'gpt-4',
              conversationId: 'conversation-1',
              messageId: 'msg-1',
              responseTime: 100,
            }),
            findProviderForOrganization: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: ToolExecutorService,
          useValue: {
            executeTool: jest.fn().mockResolvedValue({ success: true, data: null }),
          },
        },
        {
          provide: CanonicalMemoryService,
          useValue: {
            search: jest.fn().mockResolvedValue([]),
            put: jest.fn().mockResolvedValue({ id: 'mem-test', mode: 'memory' }),
          },
        },
        {
          provide: AuditLogService,
          useValue: {
            log: jest.fn().mockResolvedValue(null),
            logCreate: jest.fn().mockResolvedValue(null),
            logUpdate: jest.fn().mockResolvedValue(null),
            logDelete: jest.fn().mockResolvedValue(null),
            logToolExecution: jest.fn().mockResolvedValue(null),
            logGatewayRequest: jest.fn().mockResolvedValue(null),
            logRunEvent: jest.fn().mockResolvedValue(null),
            computeChanges: jest.fn().mockReturnValue([]),
            findAll: jest.fn().mockResolvedValue({ data: [], total: 0, page: 1, limit: 50, totalPages: 0 }),
            getResourceHistory: jest.fn().mockResolvedValue([]),
          },
        },
        { provide: 'default_IORedisModuleConnectionToken', useValue: { xadd: jest.fn().mockResolvedValue('id'), expire: jest.fn().mockResolvedValue(1), duplicate: jest.fn().mockReturnValue({ xread: jest.fn().mockResolvedValue(null), disconnect: jest.fn() }) } },
      ],
    }).compile();

    service = module.get<AgentRuntimeService>(AgentRuntimeService);
    llmService = module.get(LlmProvidersService) as any;
    auditLog = module.get(AuditLogService) as any;
  });

  describe('startRun', () => {
    it('should create a run with correct initial state for an autonomous agent', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'Do something useful');

      expect(run.agentId).toBe('agent-1');
      expect(run.organizationId).toBe('org-1');
      expect(run.userId).toBe('user-1');
      expect(run.mode).toBe(AgentMode.AUTONOMOUS);
      expect(run.status).toBe(AgentRunStatus.RUNNING);
      expect(run.currentStep).toBe(0);
      expect(run.steps).toEqual([]);
      expect(run.maxSteps).toBe(50); // default

      // Conversation should have been created with the user message
      expect(run.conversationId).toBeDefined();
      expect(messageStore).toHaveLength(1);
      expect(messageStore[0].role).toBe('user');
      expect(messageStore[0].content).toBe('Do something useful');
    });

    it('should create a run with custom limits', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'Task', {
        maxSteps: 10,
        maxCostCents: 50,
        maxDurationMs: 60000,
      });

      expect(run.maxSteps).toBe(10);
      expect(run.limits.maxSteps).toBe(10);
      expect(run.limits.maxCostCents).toBe(50);
      expect(run.limits.maxDurationMs).toBe(60000);
    });

    it("records the agent's own run limits on the run, not the 50-step default", async () => {
      agentStore[0] = makeAgent({ agentConfig: { runLimits: { maxSteps: 10, maxCostCents: 25 } } } as any);

      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'Task');

      expect(run.maxSteps).toBe(10);
      expect(run.limits.maxSteps).toBe(10);
      expect(run.limits.maxCostCents).toBe(25);
    });

    it('never raises a lower request above the agent limit', async () => {
      agentStore[0] = makeAgent({ agentConfig: { runLimits: { maxSteps: 10 } } } as any);

      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'Task', { maxSteps: 5 });

      expect(run.maxSteps).toBe(5);
    });
    it('should enqueue the first step via BullMQ', async () => {
      await service.startRun('agent-1', 'org-1', 'user-1', 'Go');

      expect(mockQueue.add).toHaveBeenCalledWith(
        'next-step',
        expect.objectContaining({ runId: expect.any(String) }),
        expect.objectContaining({
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
        }),
      );
    });

    it('should stringify non-string input', async () => {
      await service.startRun('agent-1', 'org-1', 'user-1', { task: 'do stuff', priority: 'high' });

      const lastMsg = messageStore[messageStore.length - 1];
      expect(lastMsg.content).toBe(JSON.stringify({ task: 'do stuff', priority: 'high' }));
    });

    it('should throw NotFoundException for non-existent agent', async () => {
      await expect(
        service.startRun('non-existent', 'org-1', 'user-1', 'test'),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException for workflow agent', async () => {
      agentStore.push(makeAgent({ id: 'workflow-agent', mode: 'workflow' }));

      await expect(
        service.startRun('workflow-agent', 'org-1', 'user-1', 'test'),
      ).rejects.toThrow(BadRequestException);
    });

    it('refuses another member\'s private agent, and a run with no user, as not found', async () => {
      const OWNER = '0c000000-0000-4000-8000-0000000000aa';
      const MEMBER = '0c000000-0000-4000-8000-0000000000bb';
      access.member('org-1', OWNER);
      access.member('org-1', MEMBER);
      agentStore.push(makeAgent({ id: 'private-agent', visibility: 'private', createdBy: OWNER } as any));

      await expect(service.startRun('private-agent', 'org-1', MEMBER, 'test')).rejects.toThrow(NotFoundException);
      await expect(service.startRun('private-agent', 'org-1', null, 'test')).rejects.toThrow(NotFoundException);
      const own = await service.startRun('private-agent', 'org-1', OWNER, 'test');
      expect(own.agentId).toBe('private-agent');
    });

    it('should set parentRunId when provided', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'sub-task', {
        parentRunId: 'parent-run-99',
      });

      expect(run.parentRunId).toBe('parent-run-99');
    });

    it('stamps a run from a channel with its channel, and files the new conversation under the gateway', async () => {
      // What the channel spend caps sum (run.channelId), and what channel
      // retention and widget erasure find a conversation by (conversation.gatewayId).
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'hi', { channelId: 'channel-1', gatewayId: 'gw-1' });

      expect(run.channelId).toBe('channel-1');
      const saved = mockConversationRepo.save.mock.calls[0][0];
      expect(saved.gatewayId).toBe('gw-1');
    });

    it('keeps the files the input came with, by reference, on the first user message', async () => {
      await service.startRun('agent-1', 'org-1', 'user-1', 'What is this?', {
        attachments: [
          { type: 'file', fileId: 'f-1', mimeType: 'image/png', name: 'box.png', size: 108 },
          // Anything that is not a file reference is not carried: bytes are
          // built for a model call, never stored on a message.
          { type: 'image', data: 'AAAA', mimeType: 'image/png' },
        ],
      });

      const message = messageStore[messageStore.length - 1];
      expect(message.content).toBe('What is this?');
      expect(message.contentParts).toEqual([
        { type: 'text', text: 'What is this?' },
        { type: 'file', fileId: 'f-1', mimeType: 'image/png', name: 'box.png', size: 108 },
      ]);
    });

    it('leaves a run no channel started unstamped', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'hi');
      expect(run.channelId).toBeNull();
      expect(mockConversationRepo.save.mock.calls[0][0].gatewayId).toBeUndefined();
    });
  });

  describe('processStep', () => {
    it('should return done without changes when run is already completed', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      run.status = AgentRunStatus.COMPLETED;
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);
      expect(result).toBe('done');
    });

    it('should return done when run is not found', async () => {
      const result = await service.processStep('non-existent-run');
      expect(result).toBe('done');
    });

    it('should fail run when max steps exceeded', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      run.currentStep = 50;
      run.maxSteps = 50;
      run.limits = { maxSteps: 50 };
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.status).toBe(AgentRunStatus.FAILED);
      // Code plus explanation, never a bare stop: the caller can tell
      // what tripped and what to do about it.
      expect(updatedRun!.error).toMatch(/^MAX_STEPS_EXCEEDED: /);
      expect(updatedRun!.metadata?.limitTrip?.code).toBe('MAX_STEPS_EXCEEDED');
    });

    it('should fail run when budget exceeded (totalCost is dollars, maxCostCents is cents)', async () => {
      // run.totalCost accumulates dollars from llmResponse.cost.
      // maxCostCents is, per its name, in cents.
      // The limit is $1 (100 cents); totalCost of $1.50 should trip it.
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      run.totalCost = 1.5; // $1.50 in real dollars
      run.limits = { maxCostCents: 100 }; // $1.00 cap
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.status).toBe(AgentRunStatus.FAILED);
      expect(updatedRun!.error).toMatch(/^BUDGET_EXCEEDED: /);
    });

    it('should NOT trip budget when dollars are still under the cents cap', async () => {
      // Regression: previously `totalCost >= maxCostCents` compared dollars
      // to cents, so $0.50 (50 cents) triggered a 100-cent cap. The fix
      // converts totalCost to cents before the comparison.
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      run.totalCost = 0.5; // $0.50 = 50 cents
      run.limits = { maxCostCents: 100 }; // $1.00 cap
      await mockRunRepo.save(run);

      // With the buggy code (`0.5 >= 100` false) this test would also have
      // passed, so the key assertion is the *opposite* one below: a
      // previously-permitted value is still permitted, AND the next test
      // verifies that a value that SHOULD trip the limit actually does.
      await service.processStep(run.id);

      const updatedRun = runStore.find(r => r.id === run.id);
      // Should NOT be BUDGET_EXCEEDED — $0.50 is under the $1.00 cap.
      expect(updatedRun!.error ?? '').not.toMatch(/^BUDGET_EXCEEDED/);
    });

    it('should trip budget at the exact cent boundary', async () => {
      // Regression: the pre-fix check `totalCost >= maxCostCents` only
      // tripped when totalCost (dollars) exceeded the RAW cents number,
      // e.g. needed totalCost ≥ 100 dollars to trip a 100-cent limit —
      // a 100x overrun. The fix compares totalCost * 100 (now cents)
      // against maxCostCents. This test pins the correct cent-based trip.
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      run.totalCost = 0.99; // 99 cents — under 100-cent cap
      run.limits = { maxCostCents: 100 };
      await mockRunRepo.save(run);

      await service.processStep(run.id);
      let updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.error ?? '').not.toMatch(/^BUDGET_EXCEEDED/);

      // Now bump to exactly the cap.
      // The spend per currency is what the cap reads; totalCost is its USD entry.
      updatedRun!.totalCost = 1.0; // $1.00 = 100 cents
      updatedRun!.costs = { USD: 1.0 };
      updatedRun!.currentStep = 0;
      updatedRun!.status = AgentRunStatus.RUNNING;
      updatedRun!.error = undefined as any;
      await mockRunRepo.save(updatedRun!);

      await service.processStep(run.id);
      updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.error).toMatch(/^BUDGET_EXCEEDED: /);
    });

    it('should fail run when duration exceeded', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      // Set createdAt to 2 hours ago
      run.createdAt = new Date(Date.now() - 7200000);
      run.limits = { maxDurationMs: 3600000 }; // 1 hour limit
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.status).toBe(AgentRunStatus.FAILED);
      expect(updatedRun!.error).toMatch(/^TIMEOUT: /);
    });

    it('should complete run when LLM returns no tool calls', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.status).toBe(AgentRunStatus.COMPLETED);
      expect(updatedRun!.output).toBe('Mock LLM response.');
    });

    it('should complete run and increment step when LLM returns final answer', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      // Thread has just the user message from startRun
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);

      // LLM returns no tool calls, so run completes
      expect(result).toBe('done');
      const updatedRun = runStore.find(r => r.id === run.id);
      expect(updatedRun!.status).toBe(AgentRunStatus.COMPLETED);
      expect(updatedRun!.currentStep).toBe(1);
      expect(updatedRun!.steps).toHaveLength(1);
      expect(updatedRun!.steps[0].type).toBe('llm_call');
    });

    it('should increment step counters and track execution time', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      run.currentStep = 3;
      run.executionTime = 500;
      await mockRunRepo.save(run);

      await service.processStep(run.id);

      const updatedRun = runStore.find(r => r.id === run.id);
      // LLM returns no tool calls, so run completes with currentStep incremented
      expect(updatedRun!.currentStep).toBe(4);
      expect(updatedRun!.executionTime).toBeGreaterThanOrEqual(500);
    });

    it('guards the step-completion write with an optimistic CAS on currentStep', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'cas');
      const startStep = run.currentStep;
      mockRunRepo.update.mockClear();
      mockRunRepo.findOne.mockClear();

      await service.processStep(run.id);

      // The commit locks the row on the CAS (run-event-writer.ts), then
      // writes it at the head it read.
      expect(mockRunRepo.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: run.id, currentStep: startStep }),
          lock: { mode: 'pessimistic_write' },
        }),
      );
      expect(mockRunRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ id: run.id, headSeq: 0 }),
        expect.objectContaining({ currentStep: expect.any(Number) }),
      );
    });

    it('aborts (returns done) when another worker already advanced the step', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'race');
      // Simulate the CAS losing the race: the step commit's guarded UPDATE
      // matches 0 rows. (The lease claim before it is an UPDATE too, and wins.)
      const original = mockRunRepo.update.getMockImplementation()!;
      let lost = false;
      mockRunRepo.update.mockImplementation(async (criteria: any, patch: any) => {
        if (!lost && patch && 'currentStep' in patch) {
          lost = true;
          return { affected: 0 };
        }
        return (original as any)(criteria, patch);
      });

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
    });
  });

  describe('cancelRun', () => {
    it('should cancel a running run', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'cancel me');

      const cancelled = await service.cancelRun(run.id, 'org-1');

      expect(cancelled.status).toBe(AgentRunStatus.CANCELLED);
    });

    it('should throw BadRequestException when cancelling an already completed run', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'done');
      run.status = AgentRunStatus.COMPLETED;
      await mockRunRepo.save(run);

      await expect(
        service.cancelRun(run.id, 'org-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when cancelling an already failed run', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'failed');
      run.status = AgentRunStatus.FAILED;
      await mockRunRepo.save(run);

      await expect(
        service.cancelRun(run.id, 'org-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when cancelling an already cancelled run', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'cancelled');
      run.status = AgentRunStatus.CANCELLED;
      await mockRunRepo.save(run);

      await expect(
        service.cancelRun(run.id, 'org-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw NotFoundException for non-existent run', async () => {
      await expect(
        service.cancelRun('non-existent', 'org-1'),
      ).rejects.toThrow(NotFoundException);
    });
    it('leaves an audit row naming who cancelled it', async () => {
      // AuditAction.RUN_CANCEL was declared and emitted by nothing.
      // Cancelling stops work the organization is paying for and any
      // member can do it, so it belongs in the trail like run_start.
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'cancel me');
      auditLog.log.mockClear();

      await service.cancelRun(run.id, 'org-1', undefined, 'user-9');
      // The audit write is fire-and-forget, so let its microtask land.
      await Promise.resolve();

      const cancelRows = auditLog.log.mock.calls
        .map((c: any[]) => c[0])
        .filter((e: any) => e.action === AuditAction.RUN_CANCEL);
      expect(cancelRows).toHaveLength(1);
      expect(cancelRows[0]).toMatchObject({
        organizationId: 'org-1',
        userId: 'user-9',
        resourceType: AuditResource.AGENT_RUN,
        resourceId: run.id,
      });
      expect(cancelRows[0].details).toMatchObject({ kind: 'autonomous_run', agentId: 'agent-1' });
    });

    it('a refused cancel writes no audit row', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'done');
      run.status = AgentRunStatus.COMPLETED;
      await mockRunRepo.save(run);
      auditLog.log.mockClear();

      await expect(service.cancelRun(run.id, 'org-1')).rejects.toThrow(BadRequestException);

      expect(
        auditLog.log.mock.calls.filter((c: any[]) => c[0]?.action === AuditAction.RUN_CANCEL),
      ).toHaveLength(0);
    });
  });

  describe('sendInput', () => {
    it('should add user message to thread and resume when run is waiting_input', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'initial');
      run.status = AgentRunStatus.WAITING_INPUT;
      await mockRunRepo.save(run);

      const updated = await service.sendInput(run.id, 'org-1', 'Here is my input');

      expect(updated.status).toBe(AgentRunStatus.RUNNING);
      // User message should have been persisted
      const userMessages = messageStore.filter(m => m.content === 'Here is my input');
      expect(userMessages).toHaveLength(1);
      expect(userMessages[0].role).toBe('user');

      // Should enqueue next step
      expect(mockQueue.add).toHaveBeenCalledTimes(2); // once for startRun, once for sendInput
    });

    it('keeps the files a follow-up message came with, by reference, on its user message', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'initial');
      run.status = AgentRunStatus.WAITING_INPUT;
      await mockRunRepo.save(run);

      await service.sendInput(run.id, 'org-1', 'And this one?', undefined, [
        { type: 'file', fileId: 'f-2', mimeType: 'application/pdf', name: 'invoice.pdf', size: 900 },
      ]);

      const message = messageStore.find((m) => m.content === 'And this one?')!;
      expect(message.contentParts).toEqual([
        { type: 'text', text: 'And this one?' },
        { type: 'file', fileId: 'f-2', mimeType: 'application/pdf', name: 'invoice.pdf', size: 900 },
      ]);
    });

    it('should throw BadRequestException when run is RUNNING (not waiting)', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'running');

      await expect(
        service.sendInput(run.id, 'org-1', 'unwanted input'),
      ).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when run is COMPLETED', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'done');
      run.status = AgentRunStatus.COMPLETED;
      await mockRunRepo.save(run);

      await expect(
        service.sendInput(run.id, 'org-1', 'too late'),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('listRuns', () => {
    beforeEach(async () => {
      // Create 25 runs
      for (let i = 0; i < 25; i++) {
        const run = mockRunRepo.create({
          agentId: 'agent-1',
          organizationId: 'org-1',
          userId: 'user-1',
          mode: AgentMode.AUTONOMOUS,
          status: AgentRunStatus.COMPLETED,
          thread: [],
          steps: [],
          currentStep: 0,
          maxSteps: 50,
          input: {},
          limits: {},
        });
        await mockRunRepo.save(run);
      }
    });

    it('should return correct pagination for page 1', async () => {
      const result = await service.listRuns('agent-1', 'org-1', 1, 10);

      expect(result.data).toHaveLength(10);
      expect(result.total).toBe(25);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(10);
      expect(result.totalPages).toBe(3);
    });

    it('should return correct pagination for last page', async () => {
      const result = await service.listRuns('agent-1', 'org-1', 3, 10);

      expect(result.data).toHaveLength(5);
      expect(result.total).toBe(25);
      expect(result.page).toBe(3);
      expect(result.totalPages).toBe(3);
    });

    it('should return empty data for non-existent agent', async () => {
      const result = await service.listRuns('non-existent', 'org-1', 1, 10);

      expect(result.data).toHaveLength(0);
      expect(result.total).toBe(0);
      expect(result.totalPages).toBe(0);
    });
  });

  describe('getRun', () => {
    it('should return a run by id and orgId', async () => {
      const created = await service.startRun('agent-1', 'org-1', 'user-1', 'get me');

      const fetched = await service.getRun(created.id, 'org-1');
      expect(fetched.id).toBe(created.id);
    });

    it('should throw NotFoundException for non-existent run', async () => {
      await expect(
        service.getRun('fake-id', 'org-1'),
      ).rejects.toThrow(NotFoundException);
    });

    // Regression: the run-scoped controller endpoints live under
    // /agents/:id/runs/:runId/... — but the previous getRun signature
    // ignored `:id` and would resolve any runId in the caller's org
    // regardless of which agent it was attached to. The optional
    // `agentId` argument asserts the binding.
    describe('agent-id binding (regression)', () => {
      beforeEach(() => {
        // Seed a second agent in the same org so the mismatch case
        // has something to compare against.
        agentStore.push(makeAgent({ id: 'agent-2', name: 'Other Agent' }));
      });

      it('returns the run when agentId matches', async () => {
        const created = await service.startRun('agent-1', 'org-1', 'user-1', 'hi');
        const fetched = await service.getRun(created.id, 'org-1', 'agent-1');
        expect(fetched.id).toBe(created.id);
      });

      it('throws NotFound when agentId does NOT match', async () => {
        const created = await service.startRun('agent-1', 'org-1', 'user-1', 'hi');
        await expect(
          service.getRun(created.id, 'org-1', 'agent-2'),
        ).rejects.toThrow(NotFoundException);
      });

      it('omitting agentId still works for unscoped lookups', async () => {
        const created = await service.startRun('agent-1', 'org-1', 'user-1', 'hi');
        const fetched = await service.getRun(created.id, 'org-1');
        expect(fetched.id).toBe(created.id);
      });
    });
  });

  describe('event emitters', () => {
    it('should create an event emitter for a new run', async () => {
      const run = await service.startRun('agent-1', 'org-1', 'user-1', 'test');
      const emitter = service.getRunEmitter(run.id);
      expect(emitter).not.toBeNull();
    });

    it('should return null for unknown run id', () => {
      const emitter = service.getRunEmitter('unknown');
      expect(emitter).toBeNull();
    });
  });

  describe('autonomous verify', () => {
    const verifyAgent = (over: any = {}) =>
      makeAgent({
        id: 'verify-agent',
        agentConfig: {
          verify: {
            enabled: true,
            checkers: [{ name: 'c1', providerId: 'provider-1' }],
            ...over,
          },
        },
      });

    const checkerReply = (content: string) => ({
      message: { role: 'assistant', content },
      usage: { totalTokens: 5 },
      cost: 0.001,
    });

    // These runs call no tool, so no checker finding could cite tool data.
    // The delivery and revision mechanics below are about a check that did
    // not pass, so the code's verification is stood in for: each checker
    // failure counts, said in the code's words. What an unverified finding
    // does is the last test of this block.
    const REASON = 'the invoice total: the answer gives total 90, but the tool results say 100';
    let confirm: jest.SpyInstance | undefined;
    beforeEach(() => {
      confirm = jest.spyOn(checkerFindings, 'verifyCheckerFinding').mockReturnValue({
        verified: true,
        finding: { item: 'the invoice total', field: 'total', answerValue: '90', toolValue: '100' },
      });
    });
    afterEach(() => confirm?.mockRestore());

    it('completes the run when the checker panel passes', async () => {
      agentStore.push(verifyAgent());
      llmService.chat.mockResolvedValue(checkerReply('{"verdict":"pass"}'));
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.COMPLETED);
      expect(stored.metadata?.verify?.verdict).toBe('pass');
      expect(stored.steps.some(s => s.type === 'verify')).toBe(true);
      // No revision feedback message was injected.
      expect(
        messageStore.some(m => m.role === 'user' && String(m.content).includes('reviewed your answer')),
      ).toBe(false);
      expect(
        messageStore.find(m => m.role === 'assistant' && m.runId === run.id)?.metadata?.internal,
      ).not.toBe(true);
    });

    // 30 staging runs: revisions after a failed check deleted correct data
    // in 11 of them. By default the check reports; it does not revise.
    it('by default reports a failed check and delivers the answer unchanged, marked, without a revision round', async () => {
      agentStore.push(verifyAgent());
      llmService.chat.mockResolvedValue(
        checkerReply('{"verdict":"fail","failures":[{"claim":"total 90","rule":"the total does not match the invoices","evidence":"secret row 7"}]}'),
      );
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.COMPLETED);
      expect(stored.workingMemory?.verifyRevisions ?? 0).toBe(0);
      expect(messageStore.some(m => m.role === 'user' && String(m.content).includes('reviewed your answer'))).toBe(false);
      expect(messageStore.some(m => m.metadata?.internalPurpose === 'verification_candidate')).toBe(false);
      expect(stored.metadata?.verify).toMatchObject({
        verdict: 'fail',
        revisions: 0,
        exhausted: false,
        reportOnly: true,
        reason: REASON,
      });
      // The answer goes out as the agent wrote it; the check's note is on the run only.
      const line = `Note: this answer's check didn't pass: ${REASON}.`;
      expect(stored.metadata?.verify).toMatchObject({ note: line, top: 'tool_mismatch' });
      expect(String(stored.output)).not.toContain("check didn't pass");
      const reply = messageStore.find(m => m.role === 'assistant' && m.runId === run.id && !m.metadata?.internal);
      expect(String(reply?.content)).not.toContain("check didn't pass");
      expect(String(reply?.content)).toBe(String(stored.output));
      const verify = stored.steps.filter(s => s.type === 'verify');
      expect(verify).toHaveLength(1);
      expect(verify[0].output).toMatchObject({ verdict: 'fail', reportOnly: true, exhausted: false });
      expect(verify[0].output.failures[0]).toMatchObject({ rule: REASON, item: 'the invoice total', field: 'total' });
    });

    it('counts the check toward "Checks passed", apart from "Completed"', async () => {
      agentStore.push(verifyAgent());
      llmService.chat.mockResolvedValue(checkerReply('{"verdict":"fail","failures":[{"rule":"wrong total","evidence":"x"}]}'));
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');
      const qb = mockAgentRepo.createQueryBuilder();
      qb.set.mockClear();

      await service.processStep(run.id);

      const sets = qb.set.mock.calls.map((c: any[]) => c[0]);
      const bump = sets.find((s: any) => s && 'totalExecutions' in s);
      expect(bump).toBeDefined();
      expect(bump.successfulExecutions()).toBe('"successfulExecutions" + 1');
      expect(bump.checkedExecutions()).toBe('"checkedExecutions" + 1');
      expect(bump.passedCheckExecutions).toBeUndefined();
    });

    it('counts a passed check as passed, and an answer nobody could check not at all', async () => {
      agentStore.push(verifyAgent());
      llmService.chat.mockResolvedValue(checkerReply('{"verdict":"pass"}'));
      const passed = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');
      const qb = mockAgentRepo.createQueryBuilder();
      qb.set.mockClear();
      await service.processStep(passed.id);
      let bump = qb.set.mock.calls.map((c: any[]) => c[0]).find((s: any) => s && 'totalExecutions' in s);
      expect(bump.checkedExecutions()).toBe('"checkedExecutions" + 1');
      expect(bump.passedCheckExecutions()).toBe('"passedCheckExecutions" + 1');

      llmService.chat.mockResolvedValue({ ...checkerReply('x'), message: { role: 'assistant', content: '{"verdict":"fail","failures":[{"rule":"a', finishReason: 'max_tokens' } });
      const unchecked = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');
      qb.set.mockClear();
      await service.processStep(unchecked.id);
      bump = qb.set.mock.calls.map((c: any[]) => c[0]).find((s: any) => s && 'totalExecutions' in s);
      expect(bump.checkedExecutions).toBeUndefined();
      expect(bump.passedCheckExecutions).toBeUndefined();
    });

    it('sends the answer back for revision when the panel fails and revising is on (within budget)', async () => {
      agentStore.push(verifyAgent({ revise: true }));
      llmService.chat.mockResolvedValue(
        checkerReply('{"verdict":"fail","failures":[{"rule":"missing total","evidence":"no sum line"}]}'),
      );
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');

      const result = await service.processStep(run.id);

      expect(result).toBe('continue');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.RUNNING);
      expect(stored.workingMemory?.verifyRevisions).toBe(1);
      const critique = messageStore.find(
        m => m.role === 'user' && String(m.content).includes('reviewed your answer'),
      );
      expect(critique).toBeDefined();
      expect(String(critique!.content)).toContain(REASON);
      expect(critique!.metadata).toMatchObject({
        internal: true,
        internalPurpose: 'verification_revision',
      });
      const rejectedDraft = messageStore.find(
        m => m.role === 'assistant' && m.runId === run.id,
      );
      expect(rejectedDraft?.metadata).toMatchObject({
        internal: true,
        internalPurpose: 'verification_candidate',
      });
    });

    it('completes anyway once the revision budget is exhausted', async () => {
      agentStore.push(verifyAgent({ revise: true, maxReviseLoops: 1 }));
      llmService.chat.mockResolvedValue(
        checkerReply('{"verdict":"fail","failures":[{"rule":"still wrong","evidence":"x"}]}'),
      );
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');
      // Pretend one revision already happened so we are at the cap.
      run.workingMemory = { verifyRevisions: 1 };
      await mockRunRepo.save(run);

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.COMPLETED);
      expect(stored.metadata?.verify?.exhausted).toBe(true);
      expect(
        messageStore.find(m => m.role === 'assistant' && m.runId === run.id)?.metadata?.internal,
      ).not.toBe(true);
    });

    it('with markAnswer on, delivers an answer whose check still failed with the note above it, on the run and in the conversation', async () => {
      agentStore.push(verifyAgent({ revise: true, maxReviseLoops: 1, markAnswer: true }));
      llmService.chat.mockResolvedValue(
        checkerReply('{"verdict":"fail","failures":[{"rule":"the total does not match the invoices","evidence":"secret row 7"}]}'),
      );
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');
      run.workingMemory = { verifyRevisions: 1 };
      await mockRunRepo.save(run);

      await service.processStep(run.id);

      const stored = runStore.find(r => r.id === run.id)!;
      const line = `Note: this answer's check didn't pass: ${REASON}.`;
      expect(String(stored.output).startsWith(line)).toBe(true);
      // The evidence quotes what the checker read; it stays off the answer.
      expect(String(stored.output)).not.toContain('secret row 7');
      expect(stored.metadata?.verify?.reason).toBe(REASON);
      const reply = messageStore.find(m => m.role === 'assistant' && m.runId === run.id && !m.metadata?.internal);
      expect(String(reply?.content).startsWith(line)).toBe(true);
    });

    it('passes an answer the checker failed on what it could not verify, and keeps that as checker notes on the step only', async () => {
      confirm?.mockRestore();
      agentStore.push(verifyAgent({ revise: true }));
      llmService.chat.mockResolvedValue(
        checkerReply('{"verdict":"fail","failures":[{"claim":"x","rule":"the summary is too long","evidence":"style"}],"notes":["wording could be tighter"]}'),
      );
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.metadata?.verify?.verdict).toBe('pass');
      expect(stored.workingMemory?.verifyRevisions ?? 0).toBe(0);
      expect(String(stored.output)).not.toMatch(/check didn't pass|too long|wording/);
      const verify = stored.steps.filter(s => s.type === 'verify');
      expect(verify[0].output.failures).toEqual([]);
      expect(verify[0].output.notes.map((n: any) => n.text)).toEqual(['the summary is too long', 'wording could be tighter']);
      const reply = messageStore.find(m => m.role === 'assistant' && m.runId === run.id && !m.metadata?.internal);
      expect(String(reply?.content)).not.toMatch(/too long|wording/);
    });

    it('delivers a passed answer unmarked', async () => {
      agentStore.push(verifyAgent());
      llmService.chat.mockResolvedValue(checkerReply('{"verdict":"pass"}'));
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');

      await service.processStep(run.id);

      const stored = runStore.find(r => r.id === run.id)!;
      expect(String(stored.output)).not.toContain("check didn't pass");
    });

    // Run b9803830: every checker reply was cut off, nothing was read, and
    // the answer was sent back for two paid revisions nobody could judge,
    // then marked "check didn't pass: verification_unavailable".
    it('does not revise an answer no checker could give a verdict on, and says it was not checked', async () => {
      agentStore.push(verifyAgent({ revise: true }));
      llmService.chat.mockResolvedValue({ ...checkerReply('{"verdict":"fail","failures":[{"rule":"a'), message: { role: 'assistant', content: '{"verdict":"fail","failures":[{"rule":"a', finishReason: 'max_tokens' } });
      const run = await service.startRun('verify-agent', 'org-1', 'user-1', 'do it');

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.COMPLETED);
      expect(stored.workingMemory?.verifyRevisions ?? 0).toBe(0);
      expect(messageStore.some(m => m.role === 'user' && String(m.content).includes('reviewed your answer'))).toBe(false);
      expect(stored.metadata?.verify).toMatchObject({ verdict: 'fail', unavailable: true, exhausted: false, reason: 'the checker could not give a verdict' });
      expect(stored.metadata?.verify).toMatchObject({ note: 'Note: this answer could not be checked: the checker could not give a verdict.', top: 'unchecked' });
      expect(String(stored.output)).not.toMatch(/could not be checked|verification_unavailable/);
      // The step says why: the reply hit the output limit.
      const verify = stored.steps.filter(s => s.type === 'verify').pop()!;
      expect(verify.output.unavailable).toBe(true);
      expect(verify.output.checkers[0].error).toMatch(/cut off at its output limit before it gave a verdict/);
    });

    it('does not run the panel when verify is disabled', async () => {
      agentStore.push(
        makeAgent({
          id: 'plain-agent',
          agentConfig: { verify: { enabled: false, checkers: [{ providerId: 'provider-1' }] } },
        }),
      );
      const run = await service.startRun('plain-agent', 'org-1', 'user-1', 'do it');

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      expect(llmService.chat).not.toHaveBeenCalled();
    });
  });

  describe('mid-loop verify', () => {
    const midAgent = (over: any) =>
      makeAgent({
        id: 'mid-agent',
        agentConfig: {
          verify: { enabled: true, checkers: [{ providerId: 'provider-1' }], ...over },
        },
      });

    it('injects advisory feedback mid-run on every_n_steps without ending the run', async () => {
      agentStore.push(midAgent({ triggers: ['every_n_steps'], everyNSteps: 1 }));
      // Agent emits a tool call (so the tool branch runs), and the checker fails.
      llmService.chatStream.mockResolvedValueOnce({
        message: {
          role: 'assistant',
          content: 'working on it',
          toolCalls: [{ id: 't1', name: 'x', parameters: {} }],
        },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        cost: 0,
      });
      llmService.chat.mockResolvedValue({
        message: {
          role: 'assistant',
          content: '{"verdict":"fail","failures":[{"rule":"off track","evidence":"wrong tool"}]}',
        },
        usage: { totalTokens: 5 },
        cost: 0.001,
      });
      const run = await service.startRun('mid-agent', 'org-1', 'user-1', 'go');

      const result = await service.processStep(run.id);

      expect(result).toBe('continue');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.RUNNING);
      expect(stored.steps.some(s => s.type === 'verify' && s.input?.mode === 'mid_loop')).toBe(true);
      const advisory = messageStore.find(
        m => m.role === 'user' && String(m.content).includes('Mid-run verification flagged'),
      );
      expect(advisory).toBeDefined();
      expect(String(advisory!.content)).toContain('off track');
      expect(advisory!.metadata).toMatchObject({
        internal: true,
        internalPurpose: 'verification_advisory',
      });
    });

    it('skips the final-output gate when on_final_output is not a configured trigger', async () => {
      agentStore.push(midAgent({ triggers: ['every_n_steps'], everyNSteps: 5 }));
      // Default chatStream → final answer, no tool calls.
      const run = await service.startRun('mid-agent', 'org-1', 'user-1', 'go');

      const result = await service.processStep(run.id);

      expect(result).toBe('done');
      const stored = runStore.find(r => r.id === run.id)!;
      expect(stored.status).toBe(AgentRunStatus.COMPLETED);
      // Final-output verify gate did not fire — no checker call.
      expect(llmService.chat).not.toHaveBeenCalled();
    });
  });
});
