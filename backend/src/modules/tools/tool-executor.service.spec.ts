import { Test, TestingModule } from '@nestjs/testing';
import { ModuleRef } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ToolExecutorService } from './tool-executor.service';
import { ExecutionAccessService } from '../../common/authorization/execution-access.service';
import { membershipFixture } from '../../test/execution-access.fixture';
import { ToolCacheRateLimitHelper } from './tool-cache-rate-limit.helper';
import { ToolStatsHelper } from './tool-stats.helper';
import { ToolHttpExecutor } from './executors/tool-http.executor';
import { ToolProtocolExecutor } from './executors/tool-protocol.executor';
import { ToolGrpcExecutor } from './executors/tool-grpc.executor';
import { ToolScriptExecutor } from './executors/tool-script.executor';
import { ToolAuthService } from './services/tool-auth.service';
import { EnvelopeCryptoService } from '../kms/envelope-crypto.service';
import { makeEnvelopeCryptoMock } from '../../test/envelope-crypto.mock';
import { hashCacheObject, sleep as sleepUtil } from './tool-execution-utils';
import { Tool, ToolType, ToolStatus } from '../../entities/tool.entity';
import { ToolExecution } from '../../entities/tool-execution.entity';
import { GatewayTool } from '../../entities/gateway-tool.entity';
import { Api } from '../../entities/api.entity';
import { ApiSchema } from '../../entities/api-schema.entity';
import { Operation } from '../../entities/operation.entity';
import { User } from '../../entities/user.entity';
import { Credential } from '../../entities/credential.entity';
import { NodeSandboxService } from './node-sandbox/node-sandbox.service';
import { SdkCodeAssemblerService } from './node-sandbox/sdk-code-assembler.service';
import { GrpcCallerService } from './executors/grpc-caller.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { RunnerCallService } from '../runner/runner-call.service';
import { RunWorkspaceService } from '../runner/run-workspace.service';
import { RunnerCallError, RUNNER_CALL_ERRORS } from '../runner/runner-call.service';
import { runWithRequestContext } from '../../common/request-context';
import { CanonicalMemoryService } from '../memory/canonical/canonical-memory.service';
import { McpSourcesService } from '../mcp-sources/mcp-sources.service';
import { McpClientError } from '../mcp-sources/mcp-client.service';

jest.mock('axios', () => {
  const mockAxios: any = jest.fn();
  mockAxios.isAxiosError = jest.fn();
  return {
    __esModule: true,
    default: mockAxios,
  };
});

// The retry loop in the orchestrator calls `sleep` from the shared
// utils module for its exponential backoff. Live setTimeout would
// add seconds to the test run per retry, so mock the helper with a
// resolved promise. Everything else in the utils module stays real.
jest.mock('./tool-execution-utils', () => {
  const actual = jest.requireActual('./tool-execution-utils');
  return { ...actual, sleep: jest.fn().mockResolvedValue(undefined) };
});

describe('ToolExecutorService', () => {
  let service: ToolExecutorService;
  let toolRepository: any;
  let toolExecutionRepository: any;
  let userRepository: any;
  let mockRedis: any;

  beforeEach(async () => {
    jest.clearAllMocks();

    mockRedis = {
      get: jest.fn(),
      set: jest.fn(),
      setex: jest.fn(),
      del: jest.fn(),
      incr: jest.fn(),
      expire: jest.fn(),
    };

    // bumpToolStats issues an atomic SQL UPDATE via createQueryBuilder.
    // The spec doesn't need to inspect the SQL — it just needs the chain
    // to resolve so recordExecution can finish. Provide a noop chain.
    const qbUpdateChain: any = {
      update: jest.fn().mockReturnThis(),
      set: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      execute: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ToolExecutorService,
        ToolCacheRateLimitHelper,
        ToolStatsHelper,
        // Real executor + auth instances so the dispatch in
        // ToolExecutorService can call through to them. Their
        // constructor dependencies are satisfied by the mocked
        // repositories + helpers below.
        ToolHttpExecutor,
        ToolProtocolExecutor,
        ToolGrpcExecutor,
        ToolScriptExecutor,
        ToolAuthService,
        // The real execution gate. These calls name no real user, so only
        // org tools run -- which is every tool this file executes.
        { provide: ExecutionAccessService, useValue: membershipFixture().executionAccess },
        { provide: EnvelopeCryptoService, useValue: makeEnvelopeCryptoMock() },
        {
          provide: getRepositoryToken(Tool),
          useValue: {
            findOne: jest.fn(),
            createQueryBuilder: jest.fn().mockReturnValue(qbUpdateChain),
          },
        },
        {
          // The gateway_tools row carrying `securityPolicy`. Null here: a
          // tool executed without a gatewayId has no gateway policy, which
          // is what every case in this file exercises.
          provide: getRepositoryToken(GatewayTool),
          useValue: {
            findOne: jest.fn().mockResolvedValue(null),
          },
        },
        {
          provide: getRepositoryToken(ToolExecution),
          useValue: {
            find: jest.fn(),
            create: jest.fn(),
            save: jest.fn(),
            createQueryBuilder: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(Api),
          useValue: {
            findOne: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(Operation),
          useValue: {
            findOne: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(User),
          useValue: {
            findOne: jest.fn(),
          },
        },
        {
          provide: getRepositoryToken(Credential),
          useValue: {
            findOne: jest.fn(),
            update: jest.fn().mockResolvedValue({ affected: 1 }),
          },
        },
        {
          provide: 'default_IORedisModuleConnectionToken',
          useValue: mockRedis,
        },
        // ModuleRef is consumed by ToolScriptExecutor (for LLM call
        // routing) and ToolAuthService (for OAuth2 refresh). The spec
        // doesn't exercise either path, so a stub that returns null
        // on `.get(...)` is fine.
        {
          provide: ModuleRef,
          useValue: { get: jest.fn().mockReturnValue(null) },
        },
        {
          provide: NodeSandboxService,
          useValue: {
            execute: jest.fn().mockResolvedValue({ success: true, data: null, executionTimeMs: 0 }),
          },
        },
        {
          provide: SdkCodeAssemblerService,
          useValue: {
            assemble: jest.fn().mockReturnValue('return null;'),
          },
        },
        // Real-gRPC executor dep + the proto-source repository its
        // operation-path needs. The spec doesn't exercise gRPC, but
        // the protocol executor's constructor pulls them.
        {
          provide: GrpcCallerService,
          useValue: {
            call: jest.fn().mockResolvedValue({ success: true, data: null, code: 0 }),
          },
        },
        {
          provide: getRepositoryToken(ApiSchema),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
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
        {
          provide: RunnerCallService,
          useValue: {
            dispatch: jest.fn().mockResolvedValue({ ok: true, result: null }),
            getPendingCount: jest.fn().mockReturnValue(0),
          },
        },
        {
          provide: RunWorkspaceService,
          useValue: { acquire: jest.fn().mockResolvedValue({ id: 'ws-auto', runnerId: 'runner-1' }) },
        },
        {
          provide: CanonicalMemoryService,
          useValue: {
            put: jest.fn().mockResolvedValue({}),
            search: jest.fn().mockResolvedValue([]),
            list: jest.fn().mockResolvedValue({ items: [], cursor: null, total: 0 }),
          },
        },
        {
          provide: McpSourcesService,
          useValue: {
            executeToolCall: jest.fn().mockResolvedValue({ success: true, data: null }),
          },
        },
      ],
    }).compile();

    service = module.get<ToolExecutorService>(ToolExecutorService);
    toolRepository = module.get(getRepositoryToken(Tool));
    toolExecutionRepository = module.get(getRepositoryToken(ToolExecution));
    userRepository = module.get(getRepositoryToken(User));
  });

  describe('executeTool', () => {
    it('should handle tool not found', async () => {
      toolRepository.findOne.mockResolvedValue(null);

      const parameters = {};
      const options = {
        userId: 'user-1',
        organizationId: 'org-1',
      };

      const result = await service.executeTool('non-existent', parameters, options);

      expect(result.success).toBe(false);
      expect(result.error).toContain('not found');
    });

    it('should handle inactive tool', async () => {
      const inactiveTool = {
        id: 'tool-1',
        status: ToolStatus.INACTIVE,
        isActive: jest.fn().mockReturnValue(false),
      } as any;

      toolRepository.findOne.mockResolvedValue(inactiveTool);

      const parameters = {};
      const options = {
        userId: 'user-1',
        organizationId: 'org-1',
      };

      const result = await service.executeTool('tool-1', parameters, options);

      expect(result.success).toBe(false);
      expect(result.error).toContain('inactive');
    });

    it('should handle user permission errors', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        isActive: jest.fn().mockReturnValue(true),
        organizationId: 'org-1',
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(false),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);

      const parameters = {};
      const options = {
        userId: 'user-1',
        organizationId: 'org-1',
      };

      const result = await service.executeTool('tool-1', parameters, options);

      expect(result.success).toBe(false);
      expect(result.error).toContain('permission');
    });

    it('scopes tool lookup to the caller organizationId', async () => {
      // Regression: the previous version loaded tools via
      // `findOne({ where: { id: toolId } })` with NO org scoping, so a
      // user with `use_tools` in their own org could execute any tool
      // in any other org just by knowing its id. The fix adds
      // `organizationId` to the where clause so the lookup returns
      // null for cross-org ids. This test verifies the literal query
      // shape so a regression can't sneak back in.
      toolRepository.findOne.mockResolvedValue(null);

      const result = await service.executeTool('tool-in-other-org', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not found/i);
      expect(toolRepository.findOne).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'tool-in-other-org',
            organizationId: 'org-1',
          }),
        }),
      );
    });

    it('rejects execution when organizationId is missing', async () => {
      // Belt-and-suspenders: even if a caller constructs options with
      // an empty orgId, the executor should treat the tool as not
      // found rather than falling back to an unscoped query.
      toolRepository.findOne.mockClear();

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: '',
      });

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/not found/i);
      // Should not have even attempted the lookup
      expect(toolRepository.findOne).not.toHaveBeenCalled();
    });

  });

  describe('getToolExecutionStats', () => {
    /**
     * Six scalars, one aggregate query.
     *
     * This used to `find()` every matching tool_executions row with no
     * `select` and no `take` and reduce them in heap. A ToolExecution
     * carries `parameters` and `result` as untruncated json (the HTTP
     * executor allows 10MB responses), and `timeframe` is caller-supplied
     * up to `month` -- a tool at 1 req/s is ~2.6M such rows, reached by
     * opening its detail page.
     */
    const aggregateQb = (row: Record<string, any> | undefined) => {
      const calls = { selects: [] as string[], wheres: [] as string[], params: {} as any };
      const qb: any = {
        select: (expr: string) => {
          calls.selects.push(expr);
          return qb;
        },
        addSelect: (expr: string) => {
          calls.selects.push(expr);
          return qb;
        },
        where: (clause: string, params?: any) => {
          calls.wheres.push(clause);
          Object.assign(calls.params, params ?? {});
          return qb;
        },
        andWhere: (clause: string, params?: any) => {
          calls.wheres.push(clause);
          Object.assign(calls.params, params ?? {});
          return qb;
        },
        getRawOne: jest.fn(async () => row),
      };
      toolExecutionRepository.createQueryBuilder.mockReturnValue(qb);
      return calls;
    };

    it('should return tool execution statistics', async () => {
      // The same four executions as before: 2 of 4 succeeded, mean 125ms,
      // 1 of 4 served from cache.
      aggregateQb({
        total: '4',
        successful: '2',
        avgTime: '125',
        cachedCount: '1',
        rateLimited: '0',
      });

      const result = await service.getToolExecutionStats('tool-1', 'org-1');

      expect(result.totalExecutions).toBe(4);
      expect(result.successfulExecutions).toBe(2);
      expect(result.failedExecutions).toBe(2);
      expect(result.averageExecutionTime).toBe(125);
      expect(result.cacheHitRate).toBe(25);
      // The row-returning read is the defect itself.
      expect(toolExecutionRepository.find).not.toHaveBeenCalled();
    });

    it('should handle empty execution history', async () => {
      aggregateQb({
        total: '0',
        successful: '0',
        avgTime: null,
        cachedCount: '0',
        rateLimited: '0',
      });

      const result = await service.getToolExecutionStats('tool-1', 'org-1');

      expect(result.totalExecutions).toBe(0);
      expect(result.successfulExecutions).toBe(0);
      expect(result.failedExecutions).toBe(0);
      expect(result.averageExecutionTime).toBe(0);
      expect(result.cacheHitRate).toBe(0);
    });

    it('bounds the window with a real timestamp predicate, not a Mongo $gte', async () => {
      // Regression: an earlier implementation passed `{ $gte: since }` as
      // the createdAt value, which TypeORM treats as a literal object
      // comparison -- silently matching zero rows regardless of timeframe.
      const calls = aggregateQb({
        total: '0',
        successful: '0',
        avgTime: null,
        cachedCount: '0',
        rateLimited: '0',
      });

      await service.getToolExecutionStats('tool-1', 'org-1', 'day');

      expect(toolExecutionRepository.createQueryBuilder).toHaveBeenCalledTimes(1);
      expect(calls.wheres).toEqual([
        'execution.toolId = :toolId',
        'execution.organizationId = :organizationId',
        'execution.createdAt >= :since',
      ]);
      expect(calls.params.toolId).toBe('tool-1');
      expect(calls.params.organizationId).toBe('org-1');
      expect(calls.params.since).toBeInstanceOf(Date);
      expect(calls.params.since).not.toHaveProperty('$gte');
      // Every selected expression is an aggregate; nothing projects a column.
      expect(calls.selects.every((e) => /^(COUNT|AVG|SUM)\(/.test(e))).toBe(true);
    });
  });

  describe('successful tool execution', () => {
    it('should successfully execute a REST API tool', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          id: 'op-1',
          method: 'GET',
          endpoint: '/users/{id}',
          api: {
            id: 'api-1',
            type: 'openapi',
            baseUrl: 'https://api.example.com',
            authentication: { type: 'none' },
          },
        },
        configuration: {},
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});

      // Mock axios to return success
      jest.spyOn(service as any, 'executeOperation').mockResolvedValue({
        success: true,
        data: { id: '123', name: 'John' },
      });
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });

      const result = await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ id: '123', name: 'John' });
      expect(result.cached).toBe(false);
      expect(result.rateLimited).toBe(false);
    });

    it('returns a clear error (not a null-deref crash) when a tool has no config and no operation', async () => {
      // Regression: a custom tool with none of the structured *Config fields
      // AND no imported operation fell through to the legacy operation path,
      // where `tool.operation!` then `operation.api` threw
      // "Cannot read properties of null (reading 'api')". That cryptic crash
      // surfaced into agent runs as a failed step. The fix returns a typed,
      // human-readable error instead.
      const brokenTool = {
        id: 'tool-1',
        name: 'Lookup Order Status',
        status: ToolStatus.ACTIVE,
        operation: null,
        // no runnerConfig / httpConfig / code / llmConfig / etc.
        configuration: {},
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(brokenTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('no executable configuration');
      expect(result.error).not.toContain('reading'); // not the null-deref message
    });
  });

  describe('runner dispatch with label requirements', () => {
    const runnerTool = () => ({
      id: 'tool-runner-1',
      name: 'laptop_shell_exec',
      status: ToolStatus.ACTIVE,
      type: ToolType.FUNCTION,
      organizationId: 'org-1',
      operation: null,
      configuration: { timeout: 5000 },
      runnerConfig: { runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: false },
    } as any);

    it('hands the agent\'s label requirements and the organization to the runner dispatch', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool());
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      const runnerCalls = (service as any).runnerCalls;

      await service.executeTool('tool-runner-1', { command: 'nvidia-smi' }, {
        userId: 'user-1',
        organizationId: 'org-1',
        runnerLabels: { gpu: 'yes' },
      });

      expect(runnerCalls.dispatch).toHaveBeenCalledWith(
        'runner-1',
        'shell.exec',
        { command: 'nvidia-smi' },
        undefined,
        expect.objectContaining({ labels: { gpu: 'yes' }, organizationId: 'org-1' }),
      );
    });

    it('sends the call to the agent\'s pinned runner, whichever runner published the tool', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool());
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      const runnerCalls = (service as any).runnerCalls;

      await service.executeTool('tool-runner-1', { command: 'uname' }, {
        userId: 'user-1',
        organizationId: 'org-1',
        runnerLabels: { gpu: 'yes' },
        pinnedRunnerId: 'runner-studio',
      });

      expect(runnerCalls.dispatch).toHaveBeenCalledWith(
        'runner-studio',
        'shell.exec',
        { command: 'uname' },
        undefined,
        expect.objectContaining({ pinned: true, labels: { gpu: 'yes' }, organizationId: 'org-1' }),
      );
    });

    it('without a pin, still goes to the tool\'s own runner and lets labels route', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool());
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      const runnerCalls = (service as any).runnerCalls;

      await service.executeTool('tool-runner-1', { command: 'uname' }, { userId: 'user-1', organizationId: 'org-1' });

      expect(runnerCalls.dispatch).toHaveBeenCalledWith('runner-1', 'shell.exec', { command: 'uname' }, undefined, expect.objectContaining({ pinned: false }));
    });

    // An explorer's shell (read-only-shell.ts): checked before dispatch.
    describe('from a read-only run', () => {
      const prepare = (method = 'shell.exec') => {
        toolRepository.findOne.mockResolvedValue({ ...runnerTool(), runnerConfig: { runnerId: 'runner-1', method, requiresWorkspace: false } });
        userRepository.findOne.mockResolvedValue({ id: 'user-1', hasPermissionInOrganization: jest.fn().mockReturnValue(true) } as any);
        jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
        return (service as any).runnerCalls;
      };

      it('runs a read command', async () => {
        const runnerCalls = prepare();
        await service.executeTool('tool-runner-1', { command: 'git log --oneline -5' }, { userId: 'user-1', organizationId: 'org-1', readOnly: true });
        expect(runnerCalls.dispatch).toHaveBeenCalledWith('runner-1', 'shell.exec', { command: 'git log --oneline -5' }, undefined, expect.any(Object));
      });

      it.each(['git push origin main', 'ls && rm -rf .', 'cat a > b', 'ls $(touch x)'])('refuses "%s" without dispatching it', async (command) => {
        const runnerCalls = prepare();
        const out = await service.executeTool('tool-runner-1', { command }, { userId: 'user-1', organizationId: 'org-1', readOnly: true });
        expect(out.success).toBe(false);
        expect(out.error).toMatch(/Explorers can only read/);
        expect(runnerCalls.dispatch).not.toHaveBeenCalled();
      });

      it('refuses an env parameter and any runner method that is not a read', async () => {
        let runnerCalls = prepare();
        const env = await service.executeTool('tool-runner-1', { command: 'git log', env: { GIT_PAGER: 'sh' } }, { userId: 'user-1', organizationId: 'org-1', readOnly: true });
        expect(env.error).toMatch(/environment variables/);
        runnerCalls = prepare('process.spawn');
        const spawn = await service.executeTool('tool-runner-1', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1', readOnly: true });
        expect(spawn.error).toMatch(/process.spawn is not available while exploring/);
        expect(runnerCalls.dispatch).not.toHaveBeenCalled();
      });

      it('leaves a call that is not read-only alone', async () => {
        const runnerCalls = prepare();
        await service.executeTool('tool-runner-1', { command: 'git push' }, { userId: 'user-1', organizationId: 'org-1' });
        expect(runnerCalls.dispatch).toHaveBeenCalled();
      });
    });
  });

  // A runner method that works inside a workspace, called by an agent run
  // with no workspaceId, runs in a workspace the run is given on the spot
  // (RunWorkspaceService). Outside a run it still says a workspace is needed.
  describe('runner dispatch that needs a workspace', () => {
    const workspaceTool = () => ({
      id: 'tool-runner-ws',
      name: 'runner.laptop.shell.exec',
      status: ToolStatus.ACTIVE,
      type: ToolType.FUNCTION,
      organizationId: 'org-1',
      operation: null,
      configuration: { timeout: 5000 },
      runnerConfig: { runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true },
    } as any);

    beforeEach(() => {
      toolRepository.findOne.mockResolvedValue(workspaceTool());
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
    });

    it('gives an agent run a workspace and dispatches into it', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      const runnerCalls = (service as any).runnerCalls;

      const result = await service.executeTool('tool-runner-ws', { command: 'ls' }, {
        userId: 'user-1',
        organizationId: 'org-1',
        runId: 'run-1',
        agentId: 'agent-1',
        runnerLabels: { os: 'mac' },
      });

      expect(result.success).toBe(true);
      expect(runWorkspaces.acquire).toHaveBeenCalledWith(expect.objectContaining({
        runnerId: 'runner-1',
        organizationId: 'org-1',
        runId: 'run-1',
        agentId: 'agent-1',
        callerUserId: 'user-1',
        labels: { os: 'mac' },
      }));
      expect(runnerCalls.dispatch).toHaveBeenCalledWith('runner-1', 'shell.exec', { command: 'ls' }, 'ws-auto', expect.any(Object));
    });

    it('makes the workspace on the pinned runner and dispatches there', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      const runnerCalls = (service as any).runnerCalls;
      runWorkspaces.acquire.mockResolvedValueOnce({ id: 'ws-studio', runnerId: 'runner-studio' });

      await service.executeTool('tool-runner-ws', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', pinnedRunnerId: 'runner-studio',
      });

      expect(runWorkspaces.acquire).toHaveBeenCalledWith(expect.objectContaining({ runnerId: 'runner-studio', pinned: true }));
      expect(runnerCalls.dispatch).toHaveBeenCalledWith('runner-studio', 'shell.exec', { command: 'ls' }, 'ws-studio', expect.objectContaining({ pinned: true }));
    });

    it('dispatches to the runner the workspace is on when labels chose another runner for it', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      const runnerCalls = (service as any).runnerCalls;
      runWorkspaces.acquire.mockResolvedValueOnce({ id: 'ws-gpu', runnerId: 'runner-gpu' });

      await service.executeTool('tool-runner-ws', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', runnerLabels: { gpu: 'yes' },
      });

      expect(runnerCalls.dispatch).toHaveBeenCalledWith('runner-gpu', 'shell.exec', { command: 'ls' }, 'ws-gpu', expect.any(Object));
    });

    it('takes the run and agent from the correlation scope (workflow tool_call nodes)', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      await runWithRequestContext({ runId: 'exec-9', agentId: 'agent-9' }, () =>
        service.executeTool('tool-runner-ws', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' }),
      );
      expect(runWorkspaces.acquire).toHaveBeenCalledWith(expect.objectContaining({ runId: 'exec-9', agentId: 'agent-9' }));
    });

    it('a workflow sub-agent\'s call works in its top-level run\'s workspace (one job, one folder)', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      await runWithRequestContext({ runId: 'exec-child', workspaceRunId: 'exec-root', agentId: 'agent-sub' }, () =>
        service.executeTool('tool-runner-ws', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' }),
      );
      expect(runWorkspaces.acquire).toHaveBeenCalledWith(expect.objectContaining({ runId: 'exec-root' }));
    });

    it('uses a workspace the caller named instead of making one', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      const runnerCalls = (service as any).runnerCalls;
      await service.executeTool('tool-runner-ws', { command: 'ls', workspaceId: 'ws-mine' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1',
      });
      expect(runWorkspaces.acquire).not.toHaveBeenCalled();
      expect(runnerCalls.dispatch).toHaveBeenCalledWith('runner-1', 'shell.exec', { command: 'ls' }, 'ws-mine', expect.any(Object));
    });

    it('outside an agent run, still says a workspaceId is needed', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      const result = await service.executeTool('tool-runner-ws', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' });
      expect(result.success).toBe(false);
      expect(result.error).toContain('requires a workspaceId');
      expect(runWorkspaces.acquire).not.toHaveBeenCalled();
    });

    it('a workspace that cannot be made is the call\'s error, and nothing is dispatched', async () => {
      const runWorkspaces = (service as any).runWorkspaces;
      const runnerCalls = (service as any).runnerCalls;
      runWorkspaces.acquire.mockRejectedValueOnce(
        new RunnerCallError(RUNNER_CALL_ERRORS.RUNNER_AT_CAPACITY, 'runner laptop already has 4 active workspace(s)'),
      );
      const result = await service.executeTool('tool-runner-ws', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', retries: 0,
      });
      expect(result.success).toBe(false);
      expect(result.error).toBe('runner_at_capacity: runner laptop already has 4 active workspace(s)');
      expect(runnerCalls.dispatch).not.toHaveBeenCalled();
    });
  });

  // An agent whose machine is a hosted environment (agentConfig.environmentId),
  // or an environment's own tool: the call goes to the caller's persistent
  // workspace there, and a parked one answers "starting, try again".
  describe('runner dispatch on a hosted environment', () => {
    const ENV_ID = 'env-1';
    let hosted: { resolveTarget: jest.Mock; touchRunner: jest.Mock };

    const runnerTool = (runnerConfig: Record<string, any>) => ({
      id: 'tool-hosted',
      name: 'env.app.shell.exec',
      status: ToolStatus.ACTIVE,
      type: ToolType.FUNCTION,
      organizationId: 'org-1',
      operation: null,
      configuration: { timeout: 5000 },
      runnerConfig,
    } as any);

    beforeEach(() => {
      hosted = { resolveTarget: jest.fn(), touchRunner: jest.fn(async () => undefined) };
      (service as any).hostedDispatch = hosted;
      userRepository.findOne.mockResolvedValue({ id: 'user-1', hasPermissionInOrganization: jest.fn().mockReturnValue(true) } as any);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
    });

    it('tells a run the machine is starting and when to try again, dispatching nothing', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockResolvedValue({ kind: 'waking', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', retryAfterMs: 10_000, message: 'starting' });

      const result = await service.executeTool('tool-hosted', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', environmentId: ENV_ID,
      });

      expect(hosted.resolveTarget).toHaveBeenCalledWith(ENV_ID, expect.objectContaining({ organizationId: 'org-1', callerUserId: 'user-1', agentId: 'agent-1' }));
      expect(result).toMatchObject({ success: false, metadata: { runnerErrorCode: 'workspace_waking', retryAfterMs: 10_000, retryable: true } });
      expect((service as any).runnerCalls.dispatch).not.toHaveBeenCalled();
      expect((service as any).runWorkspaces.acquire).not.toHaveBeenCalled();
    });

    // A cold start (image pull) answers `workspace_waking` to every retry
    // of the run. Each retry was recorded as a failed execution: an error
    // row in the audit log and the tool's success rate dragged down, for a
    // machine that was starting inside its budget. The wait is the hosted
    // runner's transitions (audited there, once each); the call is
    // recorded once, with its outcome.
    it('records a call that waited out a cold start once, with its outcome, and no error rows for the waits', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      const waking = { kind: 'waking', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', retryAfterMs: 10_000, message: 'starting' };
      hosted.resolveTarget
        .mockResolvedValueOnce(waking)
        .mockResolvedValueOnce(waking)
        .mockResolvedValueOnce({ kind: 'busy', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', retryAfterMs: 15_000, message: 'busy' })
        .mockResolvedValueOnce({ kind: 'ready', runnerId: 'runner-hosted', workspaceId: 'ws-p', hostedRunnerId: 'hr-1' });
      (service as any).runnerCalls.dispatch.mockResolvedValue({ ok: true, result: { stdout: 'ok\n', exitCode: 0 } });
      const audit = (service as any).stats.auditLogService as { logToolExecution: jest.Mock };
      audit.logToolExecution.mockClear();
      toolExecutionRepository.save.mockClear();
      const opts = { userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', environmentId: ENV_ID };

      for (let i = 0; i < 3; i++) {
        const waiting = await service.executeTool('tool-hosted', { command: 'ls' }, opts);
        expect(waiting.metadata?.retryable).toBe(true);
      }
      const done = await service.executeTool('tool-hosted', { command: 'ls' }, opts);

      expect(done.success).toBe(true);
      expect(audit.logToolExecution).toHaveBeenCalledTimes(1);
      expect(audit.logToolExecution).toHaveBeenCalledWith('org-1', 'user-1', 'tool-hosted', 'env.app.shell.exec', expect.objectContaining({ success: true }));
      expect(toolExecutionRepository.save).toHaveBeenCalledTimes(1);
    });

    it('records the outcome once when the machine did not come up', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget
        .mockResolvedValueOnce({ kind: 'waking', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', retryAfterMs: 10_000, message: 'starting' })
        .mockRejectedValueOnce(Object.assign(new Error('did not start within 300 seconds'), { code: 'workspace_unavailable', machine: { failed: true, error: null } }));
      const audit = (service as any).stats.auditLogService as { logToolExecution: jest.Mock };
      audit.logToolExecution.mockClear();
      const opts = { userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', environmentId: ENV_ID };

      await service.executeTool('tool-hosted', { command: 'ls' }, opts);
      const failed = await service.executeTool('tool-hosted', { command: 'ls' }, opts);

      expect(failed.success).toBe(false);
      expect(audit.logToolExecution).toHaveBeenCalledTimes(1);
      expect(audit.logToolExecution).toHaveBeenCalledWith('org-1', 'user-1', 'tool-hosted', 'env.app.shell.exec', expect.objectContaining({ success: false }));
    });

    it('marks a call whose machine failed to start, with the machine\'s raw error, so a run can fail on it', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      const tls = 'Get "https://k8s.example:6443/api": x509: certificate signed by unknown authority';
      hosted.resolveTarget.mockRejectedValue(
        Object.assign(new Error('The machine for this environment failed to start'), { code: 'workspace_unavailable', machine: { failed: true, error: tls } }),
      );

      const result = await service.executeTool('tool-hosted', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', environmentId: ENV_ID,
      });

      expect(result).toMatchObject({ success: false, metadata: { runnerErrorCode: 'workspace_unavailable', machineFailed: true, machineError: tls } });
      // An interactive caller (the UI, MCP) gets the same sentence and detail a run does.
      expect(result.metadata?.machineProblem).toEqual({ sentence: "Can't reach the cluster: its certificate isn't trusted", detail: tls });
      expect((service as any).runnerCalls.dispatch).not.toHaveBeenCalled();
    });

    it('does not mark an ordinary unavailable workspace as a machine failure', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockRejectedValue(Object.assign(new Error('A run with no user cannot be given a hosted workspace'), { code: 'workspace_required' }));

      const result = await service.executeTool('tool-hosted', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1', environmentId: ENV_ID });

      expect(result.success).toBe(false);
      expect(result.metadata?.machineFailed).toBeUndefined();
    });

    it('dispatches into the caller\'s persistent workspace on the environment\'s runner, whichever runner published the tool', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockResolvedValue({ kind: 'ready', runnerId: 'runner-hosted', workspaceId: 'ws-p', hostedRunnerId: 'hr-1' });

      const result = await service.executeTool('tool-hosted', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', environmentId: ENV_ID,
      });

      expect(result.success).toBe(true);
      expect((service as any).runWorkspaces.acquire).not.toHaveBeenCalled();
      expect((service as any).runnerCalls.dispatch).toHaveBeenCalledWith('runner-hosted', 'shell.exec', { command: 'ls' }, 'ws-p', expect.objectContaining({ labels: undefined }));
      expect(hosted.touchRunner).toHaveBeenCalledWith('runner-hosted');
    });

    it('routes an environment\'s own tool there without a run or a workspaceId', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ environmentId: ENV_ID, environmentName: 'app', method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockResolvedValue({ kind: 'ready', runnerId: 'runner-hosted', workspaceId: 'ws-p', hostedRunnerId: 'hr-1' });

      const result = await service.executeTool('tool-hosted', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' });

      expect(result.success).toBe(true);
      expect(hosted.resolveTarget).toHaveBeenCalledWith(ENV_ID, expect.anything());
      expect((service as any).runnerCalls.dispatch).toHaveBeenCalledWith('runner-hosted', 'shell.exec', { command: 'ls' }, 'ws-p', expect.any(Object));
    });

    it('answers a machine that cannot start with its code, and refuses plainly where hosted environments are absent', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ environmentId: ENV_ID, method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockRejectedValue(Object.assign(new Error('did not start within 180 seconds'), { code: 'workspace_unavailable' }));
      const failed = await service.executeTool('tool-hosted', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' });
      expect(failed).toMatchObject({ success: false, error: 'workspace_unavailable: did not start within 180 seconds', metadata: { runnerErrorCode: 'workspace_unavailable' } });

      (service as any).hostedDispatch = undefined;
      const absent = await service.executeTool('tool-hosted', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' });
      expect(absent).toMatchObject({ success: false, metadata: { runnerErrorCode: 'runner_not_found' } });
      expect((service as any).runnerCalls.dispatch).not.toHaveBeenCalled();
    });

    // One folder per person per environment, one job at a time in it.
    it('tells a run another job is in the workspace and when to try again, dispatching nothing', async () => {
      toolRepository.findOne.mockResolvedValue(runnerTool({ runnerId: 'runner-1', method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockResolvedValue({ kind: 'busy', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', retryAfterMs: 15_000, message: 'another job' });

      const result = await service.executeTool('tool-hosted', { command: 'ls' }, {
        userId: 'user-1', organizationId: 'org-1', runId: 'run-1', agentId: 'agent-1', environmentId: ENV_ID,
      });

      // The run is named, so its job can hold the workspace.
      expect(hosted.resolveTarget).toHaveBeenCalledWith(ENV_ID, expect.objectContaining({ runId: 'run-1' }));
      expect(result).toMatchObject({ success: false, metadata: { runnerErrorCode: 'workspace_busy', retryAfterMs: 15_000, retryable: true } });
      expect((service as any).runnerCalls.dispatch).not.toHaveBeenCalled();
    });

    it('gives a lone call\'s lease back once the call returns, even when it failed, and keeps a job\'s', async () => {
      (hosted as any).releaseLease = jest.fn(async () => undefined);
      toolRepository.findOne.mockResolvedValue(runnerTool({ environmentId: ENV_ID, method: 'shell.exec', requiresWorkspace: true }));
      hosted.resolveTarget.mockResolvedValue({ kind: 'ready', runnerId: 'runner-hosted', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', lease: { holder: 'call-1', releaseAfterCall: true } });
      (service as any).runnerCalls.dispatch.mockRejectedValueOnce(new Error('boom'));
      await expect(service.executeTool('tool-hosted', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1' })).resolves.toBeDefined();
      expect((hosted as any).releaseLease).toHaveBeenCalledWith('ws-p', 'call-1');

      (hosted as any).releaseLease.mockClear();
      hosted.resolveTarget.mockResolvedValue({ kind: 'ready', runnerId: 'runner-hosted', workspaceId: 'ws-p', hostedRunnerId: 'hr-1', lease: { holder: 'job-1', releaseAfterCall: false } });
      await service.executeTool('tool-hosted', { command: 'ls' }, { userId: 'user-1', organizationId: 'org-1', runId: 'run-1' });
      expect((hosted as any).releaseLease).not.toHaveBeenCalled();
    });
  });

  describe('mcp dispatch', () => {
    const mcpTool = () => ({
      id: 'tool-mcp-1',
      name: 'weather_get_forecast',
      status: ToolStatus.ACTIVE,
      type: ToolType.MCP,
      organizationId: 'org-1',
      operation: null,
      configuration: {
        timeout: 5000,
        mcp: { sourceId: 'src-1', remoteName: 'get_forecast', inputSchema: { type: 'object' } },
      },
    } as any);

    const allow = () => {
      userRepository.findOne.mockResolvedValue({
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
    };

    it('dispatches tools with configuration.mcp to McpSourcesService and returns the mapped data', async () => {
      const tool = mcpTool();
      toolRepository.findOne.mockResolvedValue(tool);
      allow();
      const mcpSources = (service as any).mcpSources;
      mcpSources.executeToolCall.mockResolvedValue({ success: true, data: { temp: 21 } });

      const result = await service.executeTool('tool-mcp-1', { city: 'Berlin' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ temp: 21 });
      expect(result.metadata).toMatchObject({ mcpSourceId: 'src-1', remoteName: 'get_forecast' });
      expect(mcpSources.executeToolCall).toHaveBeenCalledWith(
        'org-1',
        { sourceId: 'src-1', remoteName: 'get_forecast', inputSchema: { type: 'object' } },
        { city: 'Berlin' },
        expect.objectContaining({ timeoutMs: 5000 }),
      );
    });

    it('lets a remote ask a person only from the autonomous runtime, which can ask and call again', async () => {
      const tool = mcpTool();
      toolRepository.findOne.mockResolvedValue(tool);
      allow();
      const mcpSources = (service as any).mcpSources;
      mcpSources.executeToolCall.mockResolvedValue({ success: true, data: null });

      await service.executeTool('tool-mcp-1', {}, { userId: 'user-1', organizationId: 'org-1', runId: 'run-1', holdForApproval: 'caller' });
      expect(mcpSources.executeToolCall.mock.calls[0][3]).toMatchObject({ runId: 'run-1', canAskPerson: true });

      // A workflow step, the Test button, a gateway call: nobody to ask.
      await service.executeTool('tool-mcp-1', {}, { userId: 'user-1', organizationId: 'org-1', runId: 'run-1' });
      await service.executeTool('tool-mcp-1', {}, { userId: 'user-1', organizationId: 'org-1' });
      expect(mcpSources.executeToolCall.mock.calls[1][3]).toMatchObject({ canAskPerson: false });
      expect(mcpSources.executeToolCall.mock.calls[2][3]).toMatchObject({ runId: null, canAskPerson: false });
    });

    it('maps a remote tool error onto a failed result without throwing', async () => {
      const tool = mcpTool();
      toolRepository.findOne.mockResolvedValue(tool);
      allow();
      (service as any).mcpSources.executeToolCall.mockResolvedValue({
        success: false,
        data: [{ type: 'text', text: 'city not found' }],
        error: 'city not found',
      });

      const result = await service.executeTool('tool-mcp-1', { city: 'Nowhere' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('city not found');
    });

    it('maps McpClientError codes onto a typed failed result (never a raw 500)', async () => {
      const tool = mcpTool();
      toolRepository.findOne.mockResolvedValue(tool);
      allow();
      (service as any).mcpSources.executeToolCall.mockRejectedValue(
        new McpClientError('MCP_TIMEOUT', 'MCP request to https://mcp.example.com timed out after 5000ms or was cancelled'),
      );

      const result = await service.executeTool('tool-mcp-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('MCP_TIMEOUT');
      expect(result.metadata).toMatchObject({ mcpErrorCode: 'MCP_TIMEOUT' });
    });
  });

  describe('parameter validation', () => {
    it('should reject invalid parameters', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);

      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({
        isValid: false,
        errors: ['Missing required parameter: id'],
      });

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Invalid parameters');
    });
  });

  describe('rate limiting', () => {
    it('should enforce rate limits', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({
        limited: true,
        message: 'Rate limit of 100 requests per minute exceeded',
      });

      const result = await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.rateLimited).toBe(true);
      expect(result.error).toContain('Rate limit exceeded');
    });

    it('should skip rate limiting when skipRateLimit is true', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com', authentication: { type: 'none' } },
        },
        configuration: {},
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service as any, 'executeOperation').mockResolvedValue({ success: true, data: {} });

      const checkRateLimitSpy = jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit');

      await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
        skipRateLimit: true,
      });

      expect(checkRateLimitSpy).not.toHaveBeenCalled();
    });
  });

  describe('caching', () => {
    it('should return cached result when available', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        configuration: {
          cache: {
            enabled: true,
            ttl: 3600,
            shared: true,
          },
        },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      const cachedResult = {
        success: true,
        data: { id: '123', name: 'Cached John' },
      };

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service['cacheRateLimit'] as any, 'getCachedResult').mockResolvedValue(cachedResult);

      const result = await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(true);
      expect(result.cached).toBe(true);
      expect(result.data.name).toBe('Cached John');
    });

    it('should skip cache when skipCache is true', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com', authentication: { type: 'none' } },
        },
        configuration: {
          cache: {
            enabled: true,
            ttl: 3600,
          },
        },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service as any, 'executeOperation').mockResolvedValue({ success: true, data: {} });

      const getCachedResultSpy = jest.spyOn(service['cacheRateLimit'] as any, 'getCachedResult');

      await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
        skipCache: true,
      });

      expect(getCachedResultSpy).not.toHaveBeenCalled();
    });
  });

  describe('retry logic', () => {
    it('should retry on failure with exponential backoff', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com', authentication: { type: 'none' } },
        },
        configuration: {
          retries: 2,
        },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });

      const executeOpSpy = jest.spyOn(service as any, 'executeOperation')
        .mockRejectedValueOnce(new Error('Temporary failure'))
        .mockRejectedValueOnce(new Error('Temporary failure 2'))
        .mockResolvedValueOnce({ success: true, data: { recovered: true } });

      const result = await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(true);
      expect(result.retryCount).toBe(2);
      expect(executeOpSpy).toHaveBeenCalledTimes(3);
    });

    it('should return failure after max retries exceeded', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com', authentication: { type: 'none' } },
        },
        configuration: {
          retries: 1,
        },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service as any, 'executeOperation').mockRejectedValue(new Error('Persistent failure'));

      const result = await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
        retries: 1,
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('Execution failed after');
      expect(result.error).toContain('Persistent failure');
    });

    it('does not retry a call whose caller has already given up', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com', authentication: { type: 'none' } },
        },
        configuration: { retries: 3 },
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue({ id: 'user-1', hasPermissionInOrganization: jest.fn().mockReturnValue(true) });
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});
      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });

      // The run was cancelled while the call was in flight: the call rejects
      // because its signal aborted, which is what axios does.
      const cancel = new AbortController();
      const executeOpSpy = jest.spyOn(service as any, 'executeOperation').mockImplementation(async () => {
        cancel.abort();
        throw new Error('canceled');
      });

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
        signal: cancel.signal,
      });

      expect(result.success).toBe(false);
      expect(executeOpSpy).toHaveBeenCalledTimes(1);
      expect(sleepUtil).not.toHaveBeenCalled();
    });
  });

  describe('generateCacheKey', () => {
    it('should generate consistent cache key for same parameters', () => {
      const params1 = { userId: '123', filter: 'active' };
      const params2 = { userId: '123', filter: 'active' };

      const key1 = service['cacheRateLimit'].generateCacheKey('tool-1', params1);
      const key2 = service['cacheRateLimit'].generateCacheKey('tool-1', params2);

      expect(key1).toBe(key2);
      expect(key1).toContain('tool_cache:tool-1:');
    });

    it('should generate different keys for different parameters', () => {
      const params1 = { userId: '123', filter: 'active' };
      const params2 = { userId: '456', filter: 'active' };

      const key1 = service['cacheRateLimit'].generateCacheKey('tool-1', params1);
      const key2 = service['cacheRateLimit'].generateCacheKey('tool-1', params2);

      expect(key1).not.toBe(key2);
    });

    it('should generate different keys for different tool IDs', () => {
      const params = { userId: '123' };

      const key1 = service['cacheRateLimit'].generateCacheKey('tool-1', params);
      const key2 = service['cacheRateLimit'].generateCacheKey('tool-2', params);

      expect(key1).not.toBe(key2);
    });

    it('should handle parameter order consistently', () => {
      const params1 = { a: '1', b: '2', c: '3' };
      const params2 = { c: '3', a: '1', b: '2' };

      const key1 = service['cacheRateLimit'].generateCacheKey('tool-1', params1);
      const key2 = service['cacheRateLimit'].generateCacheKey('tool-1', params2);

      expect(key1).toBe(key2);
    });
  });


  describe('Real Business Logic - Caching System', () => {
    describe('getCachedResult', () => {
      it('should return cached result when available', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true, ttl: 300 } },
        } as any;

        const parameters = { id: '123', type: 'user' };
        const cachedData = {
          success: true,
          data: { id: '123', name: 'John' },
          executionTime: 150,
          cached: false,
          rateLimited: false,
          retryCount: 0,
        };

        const cacheKey = `tool_cache:tool-1:${hashCacheObject(parameters)}`;
        mockRedis.get.mockResolvedValue(JSON.stringify(cachedData));

        const result = await service['cacheRateLimit'].getCachedResult(mockTool, parameters);

        expect(result).toEqual(cachedData);
        expect(mockRedis.get).toHaveBeenCalledWith(cacheKey);
      });

      it('should return null when cache is empty', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true } },
        } as any;

        mockRedis.get.mockResolvedValue(null);

        const result = await service['cacheRateLimit'].getCachedResult(mockTool, { id: '123' });

        expect(result).toBeNull();
      });

      it('should return null on cache read error', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true } },
        } as any;

        mockRedis.get.mockRejectedValue(new Error('Redis connection failed'));

        const result = await service['cacheRateLimit'].getCachedResult(mockTool, { id: '123' });

        expect(result).toBeNull();
      });

      it('should handle invalid JSON in cache gracefully', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true } },
        } as any;

        mockRedis.get.mockResolvedValue('invalid json {{{');

        const result = await service['cacheRateLimit'].getCachedResult(mockTool, { id: '123' });

        expect(result).toBeNull();
      });
    });

    describe('cacheResult', () => {
      it('should cache successful result with configured TTL', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true, ttl: 600 } },
        } as any;

        const parameters = { id: '123' };
        const result = {
          success: true,
          data: { id: '123', name: 'John' },
          executionTime: 200,
          cached: false,
          rateLimited: false,
          retryCount: 0,
        };

        mockRedis.setex.mockResolvedValue('OK');

        await service['cacheRateLimit'].cacheResult(mockTool, parameters, result);

        const cacheKey = `tool_cache:tool-1:${hashCacheObject(parameters)}`;
        expect(mockRedis.setex).toHaveBeenCalledWith(cacheKey, 600, JSON.stringify(result));
      });

      it('should use default TTL when not configured', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true } },
        } as any;

        mockRedis.setex.mockResolvedValue('OK');

        await service['cacheRateLimit'].cacheResult(mockTool, { id: '123' }, {
          success: true,
          data: {},
          executionTime: 0,
          cached: false,
          rateLimited: false,
          retryCount: 0,
        });

        expect(mockRedis.setex).toHaveBeenCalledWith(expect.any(String), 300, expect.any(String)); // Default 5 min
      });

      it('should not cache failed results', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: { cache: { enabled: true } },
        } as any;

        const result = {
          success: false,
          error: 'API error',
          executionTime: 0,
          cached: false,
          rateLimited: false,
          retryCount: 0,
        };

        await service['cacheRateLimit'].cacheResult(mockTool, { id: '123' }, result);

        expect(mockRedis.set).not.toHaveBeenCalled();
      });
    });
  });

  describe('Real Business Logic - Rate Limiting System', () => {
    describe('checkRateLimit', () => {
      it('should allow requests under rate limit', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: {
            rateLimit: { maxRequests: 100, windowMs: 60000 },
          },
        } as any;

        const options = {
          userId: 'user-1',
          organizationId: 'org-1',
        };

        mockRedis.incr.mockResolvedValue(50); // 50 requests in current window
        mockRedis.expire.mockResolvedValue(1);

        const result = await service['cacheRateLimit'].checkRateLimit(mockTool, options);

        expect(result.limited).toBe(false);
      });

      it('should block requests exceeding rate limit', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: {
            rateLimit: { requestsPerMinute: 100 },
          },
        } as any;

        const options = {
          userId: 'user-1',
          organizationId: 'org-1',
        };

        mockRedis.incr.mockResolvedValue(101); // Exceeds limit
        mockRedis.expire.mockResolvedValue(1);

        const result = await service['cacheRateLimit'].checkRateLimit(mockTool, options);

        expect(result.limited).toBe(true);
        expect(result.message).toContain('100');
      });

      it('should create separate rate limits per user', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: {
            rateLimit: { requestsPerMinute: 50 },
          },
        } as any;

        mockRedis.incr.mockResolvedValue(1);
        mockRedis.expire.mockResolvedValue(1);

        await service['cacheRateLimit'].checkRateLimit(mockTool, { userId: 'user-1', organizationId: 'org-1' });
        await service['cacheRateLimit'].checkRateLimit(mockTool, { userId: 'user-2', organizationId: 'org-1' });

        expect(mockRedis.incr).toHaveBeenCalledTimes(2);
        expect(mockRedis.incr).toHaveBeenCalledWith(expect.stringContaining('user-1'));
        expect(mockRedis.incr).toHaveBeenCalledWith(expect.stringContaining('user-2'));
      });

      it('should allow requests when rate limiting is not configured', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: {},
        } as any;

        const result = await service['cacheRateLimit'].checkRateLimit(mockTool, {
          userId: 'user-1',
          organizationId: 'org-1',
        });

        expect(result.limited).toBe(false);
        expect(mockRedis.incr).not.toHaveBeenCalled();
      });

      it('should allow requests on Redis error (fail open)', async () => {
        const mockTool = {
          id: 'tool-1',
          configuration: {
            rateLimit: { requestsPerMinute: 100 },
          },
        } as any;

        mockRedis.incr.mockRejectedValue(new Error('Redis connection failed'));

        const result = await service['cacheRateLimit'].checkRateLimit(mockTool, {
          userId: 'user-1',
          organizationId: 'org-1',
        });

        expect(result.limited).toBe(false);
      });
    });
  });

  describe('Real Business Logic - Retry Mechanism with Exponential Backoff', () => {
    it('should retry failed operations with exponential backoff', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          id: 'op-1',
          method: 'GET',
          endpoint: '/unstable',
          api: {
            type: 'openapi',
            baseUrl: 'https://api.example.com',
            authentication: { type: 'none' },
          },
        },
        configuration: { retries: 3 },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});

      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service['cacheRateLimit'] as any, 'getCachedResult').mockResolvedValue(null);

      // First 2 attempts fail, 3rd succeeds
      jest.spyOn(service as any, 'executeOperation')
        .mockRejectedValueOnce(new Error('Connection timeout'))
        .mockRejectedValueOnce(new Error('Connection timeout'))
        .mockResolvedValueOnce({
          success: true,
          data: { id: '123' },
        });

      const result = await service.executeTool('tool-1', { id: '123' }, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(true);
      expect(result.retryCount).toBe(2);
      expect(sleepUtil).toHaveBeenCalledTimes(2);
      // Exponential backoff: 2^1 * 1000 = 2000ms, 2^2 * 1000 = 4000ms
      expect(sleepUtil).toHaveBeenNthCalledWith(1, 2000);
      expect(sleepUtil).toHaveBeenNthCalledWith(2, 4000);
    });

    it('should fail after exhausting all retries', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi' },
        },
        configuration: { retries: 2 },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});

      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service['cacheRateLimit'] as any, 'getCachedResult').mockResolvedValue(null);
      jest.spyOn(service as any, 'executeOperation')
        .mockRejectedValue(new Error('Service unavailable'));

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('failed after');
      expect(result.error).toContain('Service unavailable');
      expect(result.retryCount).toBe(3); // Initial + 2 retries
    });

    it('should respect custom retry configuration', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: { api: { type: 'openapi' } },
        configuration: { retries: 1 }, // Only 1 retry
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});

      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service['cacheRateLimit'] as any, 'getCachedResult').mockResolvedValue(null);
      jest.spyOn(service as any, 'executeOperation')
        .mockRejectedValue(new Error('Failed'));

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.retryCount).toBe(2); // Initial + 1 retry
      expect(sleepUtil).toHaveBeenCalledTimes(1);
    });
  });

  describe('Real-World Integration Scenarios', () => {
    it('should serve cached result on second identical request', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com' },
          method: 'GET',
          endpoint: '/users/{id}',
        },
        configuration: {
          // Shared across callers: a tool that opts in (answers are otherwise kept per run).
          cache: { enabled: true, ttl: 300, shared: true },
        },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      const parameters = { id: '123' };
      const expectedData = { id: '123', name: 'John' };

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({});
      toolExecutionRepository.save.mockResolvedValue({});

      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });

      // First call: no cache
      mockRedis.get.mockResolvedValueOnce(null);
      mockRedis.set.mockResolvedValue('OK');
      mockRedis.expire.mockResolvedValue(1);
      jest.spyOn(service as any, 'executeOperation').mockResolvedValueOnce({
        success: true,
        data: expectedData,
      });

      const result1 = await service.executeTool('tool-1', parameters, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result1.cached).toBe(false);
      expect(result1.data).toEqual(expectedData);

      // Second call: cached
      mockRedis.get.mockResolvedValueOnce(JSON.stringify({
        success: true,
        data: expectedData,
        executionTime: 150,
        cached: false,
        rateLimited: false,
        retryCount: 0,
      }));

      const result2 = await service.executeTool('tool-1', parameters, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result2.cached).toBe(true);
      expect(result2.data).toEqual(expectedData);
      expect(service['executeOperation']).toHaveBeenCalledTimes(1); // Only first call
    });
  });


  describe('Record Execution Error Handling', () => {
    it('should handle recordExecution save failures gracefully', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi', baseUrl: 'https://api.example.com', authentication: { type: 'none' } },
        },
        configuration: {},
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);
      toolExecutionRepository.create.mockReturnValue({ id: 'exec-1' });
      toolExecutionRepository.save.mockRejectedValue(new Error('Database connection failed'));

      jest.spyOn((service as any).stats, 'validateParameters').mockResolvedValue({ isValid: true, errors: [] });
      jest.spyOn(service['cacheRateLimit'] as any, 'checkRateLimit').mockResolvedValue({ limited: false });
      jest.spyOn(service as any, 'executeOperation').mockResolvedValue({
        success: true,
        data: { result: 'test' },
      });

      // Should not throw even if recording fails
      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(true);
      expect(result.data).toEqual({ result: 'test' });
    });

    it('should handle recordExecution create failures on error path', async () => {
      const mockTool = {
        id: 'tool-1',
        status: ToolStatus.ACTIVE,
        operation: {
          api: { type: 'openapi' },
        },
        inputSchema: {
          validate: jest.fn().mockResolvedValue({ isValid: true, errors: [] }),
        },
      } as any;

      const mockUser = {
        id: 'user-1',
        hasPermissionInOrganization: jest.fn().mockReturnValue(true),
      } as any;

      toolRepository.findOne.mockResolvedValue(mockTool);
      userRepository.findOne.mockResolvedValue(mockUser);

      // Make save fail for both success and error recording paths
      toolExecutionRepository.save.mockRejectedValue(new Error('Database connection failed'));

      // Mock executeOperation to return an error
      jest.spyOn(service as any, 'executeOperation').mockResolvedValue({
        success: false,
        error: 'API Error',
      });

      const result = await service.executeTool('tool-1', {}, {
        userId: 'user-1',
        organizationId: 'org-1',
      });

      expect(result.success).toBe(false);
      expect(result.error).toBe('API Error');
    });
  });
});
