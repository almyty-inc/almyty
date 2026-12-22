import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AnalyticsService } from './analytics.service';
import { AnalyticsExportHelper } from './analytics-export.helper';
import { AnalyticsSummariesHelper } from './analytics-summaries.helper';
import { RequestLog } from '../../entities/request-log.entity';
import { UsageMetric } from '../../entities/usage-metric.entity';
import { ToolExecution } from '../../entities/tool-execution.entity';
import { Conversation } from '../../entities/conversation.entity';
import { Message } from '../../entities/message.entity';
import { AuditLog } from '../../entities/audit-log.entity';
import { AgentRun } from '../../entities/agent-run.entity';

/**
 * A minimal RequestLog row as it lands in the DB. `protocol` mirrors what the
 * request-logging interceptor writes into `metadata.protocol`: a value for
 * resolved-gateway / fixed protocol routes, and `null` for tool-execution
 * request logs (`.../tools/:id/execute`), which are still genuine traffic.
 */
interface FakeLog {
  orgId: string;
  protocol: string | null;
  timestamp: Date;
  statusCode: number;
  responseTime: number;
}

/**
 * Fake QueryBuilder that evaluates the chained where/andWhere predicates
 * against an in-memory list of RequestLog rows. It understands only the
 * handful of clauses getOverview builds, which is enough to prove that:
 *  - the org scope is honoured, and
 *  - the removed `metadata->>'protocol' IS NOT NULL` guard no longer drops
 *    null-protocol (tool-execution) rows from the counts.
 */
class FakeRequestLogQueryBuilder {
  private orgId: string | null = null;
  private since: Date | null = null;
  private requireProtocol = false;
  private minStatus: number | null = null;

  constructor(private readonly rows: FakeLog[]) {}

  leftJoin() {
    return this;
  }
  select() {
    return this;
  }

  where(clause: string, params: any) {
    return this.applyClause(clause, params);
  }
  andWhere(clause: string, params?: any) {
    return this.applyClause(clause, params);
  }

  private applyClause(clause: string, params: any) {
    if (clause === 'log.organizationId = :orgId') {
      this.orgId = params.orgId;
    } else if (clause.includes('log.timestamp >= :since')) {
      this.since = params.since;
    } else if (clause.includes("metadata->>'protocol' IS NOT NULL")) {
      this.requireProtocol = true;
    } else if (clause.includes('statusCode >= 500')) {
      this.minStatus = 500;
    }
    return this;
  }

  private matched(): FakeLog[] {
    return this.rows.filter((r) => {
      if (this.orgId && r.orgId !== this.orgId) return false;
      if (this.since && r.timestamp < this.since) return false;
      if (this.requireProtocol && r.protocol == null) return false;
      if (this.minStatus != null && r.statusCode < this.minStatus) return false;
      return true;
    });
  }

  async getCount() {
    return this.matched().length;
  }

  async getRawOne() {
    const m = this.matched();
    const avg = m.length ? m.reduce((s, r) => s + r.responseTime, 0) / m.length : 0;
    return { avg };
  }

  async getRawMany() {
    return [];
  }
}

describe('AnalyticsService.getOverview — protocol undercount', () => {
  let service: AnalyticsService;
  let rows: FakeLog[];

  const now = new Date();
  const recent = new Date(now.getTime() - 60 * 1000);

  const buildFor = async (logRows: FakeLog[]) => {
    rows = logRows;

    const requestLogRepository = {
      createQueryBuilder: jest.fn(() => new FakeRequestLogQueryBuilder(rows)),
    };
    // Tool executions and sessions are counted through a query builder
    // (so the private-row filter can ride along); these tests only look at
    // request logs, so both answer zero.
    const zeroQb = () => {
      const qb: any = {
        select: () => qb,
        where: () => qb,
        andWhere: () => qb,
        getCount: async () => 0,
        getRawOne: async () => ({ total: '0' }),
        getRawMany: async () => [],
      };
      return qb;
    };
    const toolExecutionRepository = {
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(zeroQb),
    };
    const conversationRepository = {
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(zeroQb),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        { provide: getRepositoryToken(RequestLog), useValue: requestLogRepository },
        { provide: getRepositoryToken(UsageMetric), useValue: {} },
        { provide: getRepositoryToken(ToolExecution), useValue: toolExecutionRepository },
        { provide: getRepositoryToken(Conversation), useValue: conversationRepository },
        { provide: getRepositoryToken(Message), useValue: {} },
        { provide: getRepositoryToken(AuditLog), useValue: {} },
        { provide: getRepositoryToken(AgentRun), useValue: {} },
        { provide: AnalyticsExportHelper, useValue: {} },
        { provide: AnalyticsSummariesHelper, useValue: {} },
      ],
    }).compile();

    service = module.get(AnalyticsService);
  };

  it('counts a slug-based gateway request (protocol resolved by the interceptor)', async () => {
    await buildFor([
      { orgId: 'org-1', protocol: 'mcp', timestamp: recent, statusCode: 200, responseTime: 40 },
    ]);

    const overview = await service.getOverview('org-1', 'user-1');

    expect(overview.last24h.requests).toBe(1);
    expect(overview.last7d.requests).toBe(1);
  });

  it('counts a tool-execution request log that carries no protocol', async () => {
    // `.../tools/:id/execute` logs are written by the interceptor (isProtocolRequest)
    // but have protocol=null. The old `protocol IS NOT NULL` guard silently
    // dropped these from Overview while getRequestLogs still showed them.
    await buildFor([
      { orgId: 'org-1', protocol: null, timestamp: recent, statusCode: 200, responseTime: 12 },
    ]);

    const overview = await service.getOverview('org-1', 'user-1');

    expect(overview.last24h.requests).toBe(1);
    expect(overview.last7d.requests).toBe(1);
  });

  it('still counts fixed-route protocol requests', async () => {
    await buildFor([
      { orgId: 'org-1', protocol: 'a2a', timestamp: recent, statusCode: 200, responseTime: 8 },
      { orgId: 'org-1', protocol: 'utcp', timestamp: recent, statusCode: 200, responseTime: 8 },
    ]);

    const overview = await service.getOverview('org-1', 'user-1');

    expect(overview.last24h.requests).toBe(2);
  });

  it('does not count another org\'s traffic (no cross-org over-count)', async () => {
    await buildFor([
      { orgId: 'org-1', protocol: 'mcp', timestamp: recent, statusCode: 200, responseTime: 10 },
      { orgId: 'org-2', protocol: 'mcp', timestamp: recent, statusCode: 200, responseTime: 10 },
      { orgId: 'org-2', protocol: null, timestamp: recent, statusCode: 200, responseTime: 10 },
    ]);

    const overview = await service.getOverview('org-1', 'user-1');

    expect(overview.last24h.requests).toBe(1);
  });

  it('counts 5xx protocol AND tool-execution rows in the error tile', async () => {
    await buildFor([
      { orgId: 'org-1', protocol: 'mcp', timestamp: recent, statusCode: 500, responseTime: 10 },
      { orgId: 'org-1', protocol: null, timestamp: recent, statusCode: 503, responseTime: 10 },
      { orgId: 'org-1', protocol: 'mcp', timestamp: recent, statusCode: 200, responseTime: 10 },
    ]);

    const overview = await service.getOverview('org-1', 'user-1');

    expect(overview.last24h.errors).toBe(2);
    expect(overview.last24h.requests).toBe(3);
  });
});

/**
 * The org scope has to be a predicate on `request_logs.organizationId`, which
 * `IDX_request_logs_organizationId_timestamp` covers together with timestamp.
 *
 * The predicate these queries used to carry --
 *   (gw.organizationId = :orgId OR log.metadata->>'organizationId' = :orgIdText)
 * -- ORs across `gateways` and `request_logs`, which no single index can
 * satisfy, so Postgres dropped to the plain timestamp index and read every
 * tenant's logs in the window before hash-joining the other orgs away.
 */
describe('AnalyticsService — request_logs org scope is index-shaped', () => {
  interface Recorded {
    wheres: string[];
    joins: string[];
    selects: string[][];
  }

  const buildRecording = async () => {
    const recorded: Recorded = { wheres: [], joins: [], selects: [] };

    const makeQb = () => {
      const qb: any = {
        leftJoin: (rel: string) => {
          recorded.joins.push(rel);
          return qb;
        },
        innerJoin: (rel: string) => {
          recorded.joins.push(rel);
          return qb;
        },
        select: (arg: any) => {
          if (Array.isArray(arg)) recorded.selects.push(arg);
          return qb;
        },
        addSelect: () => qb,
        where: (clause: string) => {
          recorded.wheres.push(clause);
          return qb;
        },
        andWhere: (clause: string) => {
          recorded.wheres.push(clause);
          return qb;
        },
        orderBy: () => qb,
        groupBy: () => qb,
        skip: () => qb,
        take: () => qb,
        getCount: async () => 0,
        getRawOne: async () => ({ avg: 0, total: '0' }),
        getRawMany: async () => [],
        getManyAndCount: async () => [[], 0],
      };
      return qb;
    };

    const repoWithQb = () => ({
      count: jest.fn().mockResolvedValue(0),
      createQueryBuilder: jest.fn(() => makeQb()),
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        { provide: getRepositoryToken(RequestLog), useValue: repoWithQb() },
        { provide: getRepositoryToken(UsageMetric), useValue: repoWithQb() },
        { provide: getRepositoryToken(ToolExecution), useValue: repoWithQb() },
        { provide: getRepositoryToken(Conversation), useValue: repoWithQb() },
        { provide: getRepositoryToken(Message), useValue: repoWithQb() },
        { provide: getRepositoryToken(AuditLog), useValue: repoWithQb() },
        { provide: getRepositoryToken(AgentRun), useValue: repoWithQb() },
        { provide: AnalyticsExportHelper, useValue: {} },
        { provide: AnalyticsSummariesHelper, useValue: {} },
      ],
    }).compile();

    return { service: module.get(AnalyticsService), recorded };
  };

  const unindexable = (clause: string) =>
    clause.includes('gw.organizationId') || clause.includes("metadata->>'organizationId'");

  it('getOverview scopes all four request_logs tiles on log.organizationId', async () => {
    const { service, recorded } = await buildRecording();

    await service.getOverview('org-1', 'user-1');

    // The visibility fragments (NOT EXISTS ... on the resource tables)
    // name organizationId too; they are not the row's org scope.
    const orgScopes = recorded.wheres.filter((c) => c.includes('organizationId') && !c.startsWith('NOT EXISTS'));
    expect(orgScopes.length).toBeGreaterThanOrEqual(4);
    expect(orgScopes.every((c) => c === 'log.organizationId = :orgId' || c.startsWith('session.') || c.startsWith('exec.'))).toBe(
      true,
    );
    expect(recorded.wheres.some(unindexable)).toBe(false);
    // No hash join to `gateways` just to find out who owns the row.
    expect(recorded.joins).not.toContain('log.gateway');
  });

  it('getTimeline scopes on log.organizationId with no gateway join', async () => {
    const { service, recorded } = await buildRecording();

    await service.getTimeline('org-1', 'day', 'hour', 'user-1');

    expect(recorded.wheres).toContain('log.organizationId = :orgId');
    expect(recorded.wheres.some(unindexable)).toBe(false);
    expect(recorded.joins).not.toContain('log.gateway');
  });

  it('getRequestLogs scopes on log.organizationId with no gateway join', async () => {
    const { service, recorded } = await buildRecording();

    await service.getRequestLogs({ organizationId: 'org-1', page: 1, limit: 50, callerId: 'user-1' });

    expect(recorded.wheres).toContain('log.organizationId = :orgId');
    expect(recorded.wheres.some(unindexable)).toBe(false);
    expect(recorded.joins).not.toContain('log.gateway');
  });

  it('getRequestLogs projects only the columns its mapper emits', async () => {
    const { service, recorded } = await buildRecording();

    await service.getRequestLogs({ organizationId: 'org-1', page: 1, limit: 50, callerId: 'user-1' });

    expect(recorded.selects).toHaveLength(1);
    const projected = recorded.selects[0];

    // The two 10,000-char text columns the mapper never reads.
    expect(projected).not.toContain('log.requestBody');
    expect(projected).not.toContain('log.responseBody');
    // Everything the mapper does read has to survive the projection.
    for (const col of [
      'log.id',
      'log.method',
      'log.path',
      'log.statusCode',
      'log.responseTime',
      'log.metadata',
      'log.gatewayId',
      'log.toolId',
      'log.userId',
      'log.userAgent',
      'log.ipAddress',
      'log.errorMessage',
      'log.requestSize',
      'log.responseSize',
      'log.timestamp',
    ]) {
      expect(projected).toContain(col);
    }
  });

  // A gateway page's Events tab lists only that gateway's requests.
  it('getRequestLogs narrows to one gateway when asked, inside the org scope', async () => {
    const { service, recorded } = await buildRecording();

    await service.getRequestLogs({ organizationId: 'org-1', page: 1, limit: 25, callerId: 'user-1', gatewayId: 'gw-1' });

    expect(recorded.wheres[0]).toBe('log.organizationId = :orgId');
    expect(recorded.wheres).toContain('log.gatewayId = :gatewayId');
  });
});

describe('AnalyticsService - what the request log and tool usage name', () => {
  const build = async (opts: { logs?: any[]; toolRows?: any[]; earlier?: any[] }) => {
    const joins: any[] = [];
    const selects: string[] = [];
    const qb = (raw: any[], many: any[]) => {
      const q: any = {
        leftJoin: (target: any, alias: string, cond: string) => {
          joins.push({ target, alias, cond });
          return q;
        },
        select: (a: any) => {
          if (typeof a === 'string') selects.push(a);
          return q;
        },
        addSelect: (a: string, alias?: string) => {
          selects.push(`${a} AS ${alias}`);
          return q;
        },
        where: () => q,
        andWhere: () => q,
        orderBy: () => q,
        groupBy: () => q,
        skip: () => q,
        take: () => q,
        getRawMany: async () => raw,
        getManyAndCount: async () => [many, many.length],
        getMany: async () => opts.earlier ?? [],
      };
      return q;
    };
    const repo = (raw: any[] = [], many: any[] = []) => ({ createQueryBuilder: jest.fn(() => qb(raw, many)) });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AnalyticsService,
        { provide: getRepositoryToken(RequestLog), useValue: repo([], opts.logs ?? []) },
        { provide: getRepositoryToken(UsageMetric), useValue: repo() },
        { provide: getRepositoryToken(ToolExecution), useValue: repo(opts.toolRows ?? []) },
        { provide: getRepositoryToken(Conversation), useValue: repo() },
        { provide: getRepositoryToken(Message), useValue: repo() },
        { provide: getRepositoryToken(AuditLog), useValue: repo() },
        { provide: getRepositoryToken(AgentRun), useValue: repo() },
        { provide: AnalyticsExportHelper, useValue: {} },
        { provide: AnalyticsSummariesHelper, useValue: {} },
      ],
    }).compile();
    return { service: module.get(AnalyticsService), joins, selects };
  };

  it('returns the MCP method and tool of each request', async () => {
    const { service } = await build({
      logs: [
        {
          id: 'l1',
          method: 'POST',
          path: '/northwind/package-checks',
          statusCode: 200,
          metadata: { protocol: 'mcp', mcp: { method: 'tools/call', tool: 'npm_get_package_latest' } },
        },
        { id: 'l2', method: 'POST', path: '/northwind/package-checks', statusCode: 200, metadata: { protocol: 'mcp', mcp: { method: 'tools/list' } } },
        { id: 'l3', method: 'POST', path: '/utcp', statusCode: 200, metadata: { protocol: 'utcp' } },
      ],
    });

    const { data } = await service.getRequestLogs({ organizationId: 'org-1', page: 1, limit: 25, callerId: 'u1' });

    expect(data.map((d: any) => [d.mcpMethod, d.mcpTool])).toEqual([
      ['tools/call', 'npm_get_package_latest'],
      ['tools/list', null],
      [null, null],
    ]);
  });

  // The Client column: the MCP client's own name, else the User-Agent.
  it('names who called each request', async () => {
    const { service } = await build({
      logs: [
        { id: 'l1', method: 'POST', path: '/p', statusCode: 200, userAgent: 'node', metadata: { mcp: { method: 'initialize', clientName: 'claude-ai', clientVersion: '0.1.0' } } },
        { id: 'l2', method: 'POST', path: '/p', statusCode: 200, userAgent: 'python-httpx/0.27', metadata: { mcp: { method: 'tools/list', clientName: 'unknown', clientVersion: null } } },
        { id: 'l3', method: 'POST', path: '/p', statusCode: 200, metadata: { mcp: { method: 'ping', clientName: 'inspector', clientVersion: null } } },
        { id: 'l4', method: 'POST', path: '/utcp', statusCode: 200, metadata: { protocol: 'utcp' } },
      ],
    });

    const { data } = await service.getRequestLogs({ organizationId: 'org-1', page: 1, limit: 25, callerId: 'u1' });

    expect(data.map((d: any) => d.client)).toEqual(['claude-ai 0.1.0', 'python-httpx/0.27', 'inspector', null]);
  });

  // Staging 2026-12-22: after initialize the Client column said "node" for the rest of the session.
  it("names a legacy session's later requests by the client its initialize named, not the User-Agent", async () => {
    const { service } = await build({
      logs: [
        { id: 'l3', method: 'POST', path: '/p', statusCode: 200, userAgent: 'node', timestamp: new Date('2026-12-22T10:02:00Z'), metadata: { mcp: { method: 'tools/call', clientName: 'unknown', clientVersion: null, sessionId: 's-1' } } },
        { id: 'l2', method: 'POST', path: '/p', statusCode: 200, userAgent: 'node', timestamp: new Date('2026-12-22T10:01:00Z'), metadata: { mcp: { method: 'tools/list', clientName: 'unknown', clientVersion: null, sessionId: 's-1' } } },
        { id: 'l1', method: 'POST', path: '/p', statusCode: 200, userAgent: 'node', timestamp: new Date('2026-12-22T10:00:00Z'), metadata: { mcp: { method: 'initialize', clientName: 'claude-code', clientVersion: '2.1.0', sessionId: 's-1' } } },
        // Another session whose initialize is not on the page: read once.
        { id: 'l4', method: 'POST', path: '/p', statusCode: 200, userAgent: 'node', timestamp: new Date('2026-12-22T09:00:00Z'), metadata: { mcp: { method: 'tools/list', clientName: 'unknown', clientVersion: null, sessionId: 's-2' } } },
        // No session: the User-Agent, as before.
        { id: 'l5', method: 'POST', path: '/p', statusCode: 200, userAgent: 'node', metadata: { mcp: { method: 'tools/list', clientName: 'unknown', clientVersion: null } } },
      ],
      earlier: [{ id: 'l0', metadata: { mcp: { method: 'initialize', clientName: 'cursor', clientVersion: '1.7', sessionId: 's-2' } } }],
    });

    const { data } = await service.getRequestLogs({ organizationId: 'org-1', page: 1, limit: 25, callerId: 'u1' });

    expect(data.map((d: any) => d.client)).toEqual(['claude-code 2.1.0', 'claude-code 2.1.0', 'claude-code 2.1.0', 'cursor 1.7', 'node']);
  });

  it('names each tool in tool usage, and null for a tool that is gone', async () => {
    const { service, joins, selects } = await build({
      toolRows: [
        { toolId: 'a99ce37b-0000-4000-8000-000000000001', toolName: 'npm_get_package_latest', totalExecutions: '3', successCount: '3', avgExecutionTime: '120', lastUsed: new Date() },
        { toolId: 'deadbeef-0000-4000-8000-000000000002', toolName: null, totalExecutions: '1', successCount: '0', avgExecutionTime: '80', lastUsed: new Date() },
      ],
    });

    const rows = await service.getToolUsage('org-1', '7d', 'u1');

    // The name is joined in the query, not looked up client-side.
    expect(joins).toEqual([expect.objectContaining({ alias: 'tool', cond: 'tool.id = exec.toolId' })]);
    expect(selects).toContain('MAX(tool.name) AS toolName');
    expect(rows.map((r) => r.toolName)).toEqual(['npm_get_package_latest', null]);
  });
});
