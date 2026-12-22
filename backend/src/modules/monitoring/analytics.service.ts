import { Injectable, Logger } from '@nestjs/common';
import { addCosts, costsInCents, otherThanUsd } from '../../common/money';
import { sumCostSql } from '../../common/cost-sql';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RequestLog } from '../../entities/request-log.entity';
import { UsageMetric, MetricType } from '../../entities/usage-metric.entity';
import { ToolExecution } from '../../entities/tool-execution.entity';
import { Tool } from '../../entities/tool.entity';
import { CodeExecution } from '../../entities/code-execution.entity';
import { Conversation } from '../../entities/conversation.entity';
import { Message } from '../../entities/message.entity';
import { AuditLog } from '../../entities/audit-log.entity';
import { AgentRun } from '../../entities/agent-run.entity';
import { GatewayType } from '../../entities/gateway.entity';
import { AnalyticsExportHelper } from './analytics-export.helper';
import { AnalyticsSummariesHelper } from './analytics-summaries.helper';
import {
  inViewerScopeAgent,
  inViewerScopeGateway,
  inViewerScopeProvider,
  inViewerScopeTool,
} from './private-rows';

/** The MCP client's own name and version on a request log row's `mcp` metadata, or null when it gave none. */
function namedMcpClient(mcp: any): string | null {
  const name = typeof mcp?.clientName === 'string' && mcp.clientName !== 'unknown' ? mcp.clientName : null;
  if (!name) return null;
  return typeof mcp.clientVersion === 'string' && mcp.clientVersion ? `${name} ${mcp.clientVersion}` : name;
}

/**
 * Who made a logged request, for the request log's Client column: the MCP
 * client's own name and version when it gave them (a modern request names
 * itself in `_meta`, a legacy one only on `initialize`), else the name its
 * legacy session's `initialize` gave (`sessions`, by Mcp-Session-Id), else
 * the User-Agent the request carried ("node"), else null.
 */
export function clientOfRequestLog(log: Pick<RequestLog, 'metadata' | 'userAgent'>, sessions?: Map<string, string>): string | null {
  const mcp = (log.metadata as any)?.mcp;
  const named = namedMcpClient(mcp);
  if (named) return named;
  const fromSession = typeof mcp?.sessionId === 'string' ? sessions?.get(mcp.sessionId) : undefined;
  if (fromSession) return fromSession;
  return log.userAgent ? log.userAgent.slice(0, 200) : null;
}
export interface RequestLogQuery {
  organizationId: string;
  page: number;
  limit: number;
  gatewayId?: string;
  /** Who is asking; other users' private gateways are left out. */
  callerId: string;
  toolId?: string;
  protocol?: string;
  statusFilter?: string;
  from?: Date;
  to?: Date;
}

export interface ExportQuery {
  organizationId: string;
  format: 'json' | 'csv';
  from?: Date;
  to?: Date;
  type: 'requests' | 'tool-executions' | 'llm-sessions';
  /** Who is exporting; other users' private gateways/providers are left out. */
  callerId: string;
}

@Injectable()
export class AnalyticsService {
  private readonly logger = new Logger(AnalyticsService.name);

  constructor(
    @InjectRepository(RequestLog)
    private readonly requestLogRepository: Repository<RequestLog>,
    @InjectRepository(UsageMetric)
    private readonly usageMetricRepository: Repository<UsageMetric>,
    @InjectRepository(ToolExecution)
    private readonly toolExecutionRepository: Repository<ToolExecution>,
    @InjectRepository(Conversation)
    private readonly conversationRepository: Repository<Conversation>,
    @InjectRepository(Message)
    private readonly messageRepository: Repository<Message>,
    @InjectRepository(AuditLog)
    private readonly auditLogRepository: Repository<AuditLog>,
    @InjectRepository(AgentRun)
    private readonly agentRunRepository: Repository<AgentRun>,
    private readonly exportHelper: AnalyticsExportHelper,
    private readonly summaries: AnalyticsSummariesHelper,
  ) {}

  /**
   * Every tile counts the caller's visible set: traffic, executions and
   * sessions tied to another member's private gateway, tool, agent or
   * provider are left out, for org admins too. A total that includes them
   * tells another member the "just me" resource exists and how busy it is.
   * No caller id means no private row is anyone's, so all are left out.
   */
  async getOverview(organizationId: string, callerId: string | null | undefined) {
    if (!organizationId) {
      throw new Error('getOverview requires organizationId');
    }

    const now = new Date();
    const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const last7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const viewer = { privateViewerId: callerId ?? null };

    // RequestLog carries its own `organizationId` (added by
    // 1750796000000-RequestLogOrganization, backfilled from the gateway and
    // from the interceptor's `metadata.organizationId`, written on every
    // insert since). Scope on that column: the older
    // `(gw.organizationId = ... OR log.metadata->>'organizationId' = ...)`
    // spanned two tables, so no index could serve it and every tile scanned
    // the whole timestamp range for EVERY tenant and then hash-joined the
    // other orgs away. `IDX_request_logs_organizationId_timestamp` matches
    // (organizationId, timestamp) directly, which is what these four tiles
    // and the timeline ask for.
    //
    // RequestLog only ever holds genuine gateway/protocol/tool-execution
    // traffic: the request-logging interceptor early-returns for anything
    // that is neither a resolved-gateway request (ProtocolContext) nor a
    // protocol/tool-execute path, so internal management XHR (GET /apis,
    // GET /gateways/..., dashboard/settings calls) is never written here.
    //
    // The old `metadata->>'protocol' IS NOT NULL` guard was therefore both
    // redundant AND lossy: tool-execution logs (`.../tools/:id/execute`) are
    // logged with no protocol, so the guard silently zeroed real traffic that
    // the Request Log surface (getRequestLogs, which has no such guard) still
    // showed. Scope on org only — the same reliable gate getRequestLogs uses.
    const logs = (since: Date) =>
      this.requestLogRepository
        .createQueryBuilder('log')
        .where('log.organizationId = :orgId', { orgId: organizationId })
        .andWhere('log.timestamp >= :since', { since })
        .andWhere(visibleRequestLog('log'), viewer);
    const executions = (since: Date) =>
      this.toolExecutionRepository
        .createQueryBuilder('exec')
        .where('exec.organizationId = :orgId', { orgId: organizationId })
        .andWhere('exec.createdAt >= :since', { since })
        .andWhere(
          `${inViewerScopeTool('exec."toolId"')} AND ${inViewerScopeGateway('exec."gatewayId"')}`,
          viewer,
        );
    const sessions = (since: Date) =>
      this.conversationRepository
        .createQueryBuilder('session')
        .where('session.organizationId = :orgId', { orgId: organizationId })
        .andWhere('session.createdAt >= :since', { since })
        .andWhere(visibleConversation('session'), viewer);

    const [
      totalRequests24h,
      totalRequests7d,
      totalToolExecs24h,
      totalToolExecs7d,
      avgResponseTime24h,
      errorCount24h,
      llmSessions24h,
      llmCost7d,
    ] = await Promise.all([
      logs(last24h).getCount().catch(() => 0),
      logs(last7d).getCount().catch(() => 0),
      executions(last24h).getCount().catch(() => 0),
      executions(last7d).getCount().catch(() => 0),
      logs(last24h)
        .select('AVG(log.responseTime)', 'avg')
        .getRawOne()
        .then(r => Math.round(r?.avg || 0))
        .catch(() => 0),
      logs(last24h)
        .andWhere('log.statusCode >= 500')
        .getCount()
        .catch(() => 0),
      sessions(last24h).getCount().catch(() => 0),
      sessions(last7d)
        .select(sumCostSql('session', 'USD', 'cents'), 'total')
        .getRawOne()
        .then(r => parseFloat(r?.total || '0'))
        .catch(() => 0),
    ]);
    // Chat spend in other currencies than USD, per currency, in cents of
    // each; never added to llmCostCents (common/money.ts).
    const foreignSessions: Array<{ costs: Record<string, number> | string | null }> = await sessions(last7d)
      .select('session.costs', 'costs')
      .andWhere(`(session."costs" - 'USD') <> '{}'::jsonb`)
      .getRawMany()
      .catch(() => []);
    let llmOther: Record<string, number> = {};
    for (const row of foreignSessions ?? []) {
      llmOther = addCosts(llmOther, otherThanUsd(row.costs as any));
    }
    const llmOtherCurrencyCents = costsInCents(llmOther);

    return {
      last24h: {
        requests: totalRequests24h,
        toolExecutions: totalToolExecs24h,
        avgResponseTime: avgResponseTime24h,
        errors: errorCount24h,
        llmSessions: llmSessions24h,
      },
      last7d: {
        requests: totalRequests7d,
        toolExecutions: totalToolExecs7d,
        // Whole dollars from the conversations' costs maps, as cents.
        llmCostCents: Math.round(llmCost7d * 10000) / 100,
        llmOtherCurrencyCents,
      },
    };
  }

  /**
   * The MCP client of each legacy session on a page of the request log,
   * by session id: named on the session's `initialize` row, which is on
   * the page or, for a page that starts later in the session, read once
   * for all its sessions (the day before the page's oldest row is enough).
   * A lookup that fails leaves the rows on their User-Agent.
   */
  private async clientsOfSessions(organizationId: string, logs: Array<Pick<RequestLog, 'metadata' | 'timestamp'>>): Promise<Map<string, string>> {
    const clients = new Map<string, string>();
    const wanted = new Set<string>();
    let oldest: number | null = null;
    for (const log of logs) {
      const mcp = (log.metadata as any)?.mcp;
      const sessionId = typeof mcp?.sessionId === 'string' ? mcp.sessionId : null;
      if (!sessionId) continue;
      const named = namedMcpClient(mcp);
      if (named) clients.set(sessionId, named);
      else wanted.add(sessionId);
      const at = log.timestamp ? new Date(log.timestamp).getTime() : NaN;
      if (Number.isFinite(at)) oldest = oldest === null ? at : Math.min(oldest, at);
    }
    const missing = [...wanted].filter((id) => !clients.has(id));
    if (!missing.length) return clients;
    try {
      const qb = this.requestLogRepository
        .createQueryBuilder('log')
        .select(['log.id', 'log.metadata'])
        .where('log.organizationId = :orgId', { orgId: organizationId })
        .andWhere(`log.metadata->'mcp'->>'sessionId' IN (:...sessionIds)`, { sessionIds: missing })
        .andWhere(`log.metadata->'mcp'->>'clientName' <> 'unknown'`);
      if (oldest !== null) qb.andWhere('log.timestamp >= :since', { since: new Date(oldest - 24 * 60 * 60 * 1000) });
      const rows = await qb.take(missing.length * 2).getMany();
      for (const row of rows) {
        const mcp = (row.metadata as any)?.mcp;
        const named = namedMcpClient(mcp);
        if (named && typeof mcp?.sessionId === 'string' && !clients.has(mcp.sessionId)) clients.set(mcp.sessionId, named);
      }
    } catch {
      // The Client column falls back to the User-Agent.
    }
    return clients;
  }

  async getRequestLogs(query: RequestLogQuery) {
    // CRITICAL: scope every read on `log.organizationId`. The original query
    // was unscoped, so any authenticated caller could see every request log
    // in the database across every organization.
    //
    // The scope predicate is the column itself, not
    // `(gw.organizationId = ... OR log.metadata->>'organizationId' = ...)`:
    // an OR spanning two tables is unindexable, so Postgres fell back to the
    // plain timestamp index and read every tenant's logs in the window before
    // hash-joining them away. `IDX_request_logs_organizationId_timestamp`
    // covers (organizationId, timestamp) exactly.
    if (!query.organizationId) {
      throw new Error('getRequestLogs requires organizationId');
    }
    const qb = this.requestLogRepository
      .createQueryBuilder('log')
      // Project only the columns the mapper below emits. `requestBody` and
      // `responseBody` are text columns the interceptor truncates at 10,000
      // chars each, so a default 50-row page dragged up to ~1 MB of bodies
      // across the wire only for the mapper to drop them.
      .select([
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
      ])
      .where('log.organizationId = :orgId', { orgId: query.organizationId })
      .orderBy('log.timestamp', 'DESC')
      .skip((query.page - 1) * query.limit)
      .take(query.limit);

    // Another member's private gateway or private tool: its traffic is not
    // listed, an org admin asking included. `?toolId=` naming one comes
    // back empty, the same as a tool that does not exist. No known caller
    // binds null, which leaves every private resource's rows out.
    const privateViewerId = query.callerId ?? null;
    qb.andWhere(`(log.gatewayId IS NULL OR ${inViewerScopeGateway('log."gatewayId"')})`, { privateViewerId });
    qb.andWhere(`(log.toolId IS NULL OR ${inViewerScopeTool('log."toolId"')})`, { privateViewerId });
    if (query.gatewayId) {
      qb.andWhere('log.gatewayId = :gatewayId', { gatewayId: query.gatewayId });
    }
    if (query.toolId) {
      qb.andWhere('log.toolId = :toolId', { toolId: query.toolId });
    }
    if (query.protocol) {
      qb.andWhere("log.metadata->>'protocol' = :protocol", { protocol: query.protocol });
    }
    if (query.statusFilter === 'error') {
      qb.andWhere('log.statusCode >= 400');
    } else if (query.statusFilter === 'success') {
      qb.andWhere('log.statusCode < 400');
    }
    if (query.from) {
      qb.andWhere('log.timestamp >= :from', { from: query.from });
    }
    if (query.to) {
      qb.andWhere('log.timestamp <= :to', { to: query.to });
    }

    const [logs, total] = await qb.getManyAndCount();
    const sessionClients = await this.clientsOfSessions(query.organizationId, logs);

    return {
      data: logs.map(log => ({
        id: log.id,
        method: log.method,
        path: log.path,
        statusCode: log.statusCode,
        responseTime: log.responseTime,
        protocol: (log.metadata as any)?.protocol || null,
        // Which MCP method (tools/call, tools/list, initialize, ...) and,
        // for a tools/call, which tool. Null for every other protocol.
        mcpMethod: (log.metadata as any)?.mcp?.method ?? null,
        mcpTool: (log.metadata as any)?.mcp?.tool ?? null,
        client: clientOfRequestLog(log, sessionClients),
        gatewayId: log.gatewayId,
        toolId: log.toolId,
        userId: log.userId,
        userAgent: log.userAgent,
        ipAddress: log.ipAddress,
        errorMessage: log.errorMessage,
        requestSize: log.requestSize,
        responseSize: log.responseSize,
        timestamp: log.timestamp,
      })),
      total,
      page: query.page,
      pages: Math.ceil(total / query.limit),
    };
  }

  /**
   * Scripts agents ran in code mode (docs/design/code-mode.md, decision 14):
   * how many, how many failed or waited for a person, and the sandbox CPU
   * they used, which is the platform's to pay for.
   */
  async getScriptUsage(organizationId: string, timeframe: string) {
    if (!organizationId) {
      throw new Error('getScriptUsage requires organizationId');
    }
    const since = this.getTimeframeDate(timeframe);
    const row = await this.toolExecutionRepository.manager
      .getRepository(CodeExecution)
      .createQueryBuilder('ce')
      .select('COUNT(*)', 'scripts')
      .addSelect(`SUM(CASE WHEN ce.status = 'failed' THEN 1 ELSE 0 END)`, 'failed')
      .addSelect(`SUM(CASE WHEN jsonb_array_length(ce.changeSet) > 0 THEN 1 ELSE 0 END)`, 'withChanges')
      .addSelect('COALESCE(SUM(ce.cpuMs), 0)', 'cpuMs')
      .addSelect('COALESCE(SUM(ce.callCount), 0)', 'calls')
      .where('ce.organizationId = :orgId', { orgId: organizationId })
      .andWhere('ce.createdAt >= :since', { since })
      .getRawOne();
    return {
      scripts: Number(row?.scripts ?? 0),
      failed: Number(row?.failed ?? 0),
      withChanges: Number(row?.withChanges ?? 0),
      cpuMs: Number(row?.cpuMs ?? 0),
      calls: Number(row?.calls ?? 0),
    };
  }

  async getToolUsage(organizationId: string, timeframe: string, callerId?: string | null) {
    if (!organizationId) {
      throw new Error('getToolUsage requires organizationId');
    }
    const since = this.getTimeframeDate(timeframe);

    const results = await this.toolExecutionRepository
      .createQueryBuilder('exec')
      .select('exec.toolId', 'toolId')
      // The name comes with the row. The page used to look it up in the
      // first page of GET /tools, so any tool past that page (and every
      // deleted one) showed as an 8-character id.
      .leftJoin(Tool, 'tool', 'tool.id = exec.toolId')
      .addSelect('MAX(tool.name)', 'toolName')
      .addSelect('COUNT(*)', 'totalExecutions')
      .addSelect('SUM(CASE WHEN exec.success = true THEN 1 ELSE 0 END)', 'successCount')
      .addSelect('AVG(exec.executionTime)', 'avgExecutionTime')
      .addSelect('MAX(exec.createdAt)', 'lastUsed')
      .where('exec.organizationId = :orgId', { orgId: organizationId })
      .andWhere('exec.createdAt >= :since', { since })
      // Only tools the caller may see: not another member's private tool
      // (nor, fail closed, an ownerless private tool, nor any for no
      // caller), and not a team tool outside the caller's teams.
      .andWhere(inViewerScopeTool('exec."toolId"'), { privateViewerId: callerId ?? null })
      .groupBy('exec.toolId')
      .orderBy('COUNT(*)', 'DESC')
      .getRawMany();

    return results.map(r => ({
      toolId: r.toolId,
      // Null once the tool is gone: the page shows "deleted tool" and the
      // id rather than the bare id it used to fall back to.
      toolName: r.toolName ?? null,
      totalExecutions: parseInt(r.totalExecutions, 10),
      successCount: parseInt(r.successCount, 10),
      successRate: r.totalExecutions > 0
        ? Math.round((parseInt(r.successCount, 10) / parseInt(r.totalExecutions, 10)) * 100)
        : 0,
      avgExecutionTime: Math.round(parseFloat(r.avgExecutionTime) || 0),
      lastUsed: r.lastUsed,
    }));
  }

  async getGatewayUsage(organizationId: string, timeframe: string, callerId: string) {
    if (!organizationId) {
      throw new Error('getGatewayUsage requires organizationId');
    }
    const since = this.getTimeframeDate(timeframe);

    // CRITICAL: previously this method took organizationId as a
    // parameter and never used it. Every authenticated user got every
    // org's per-gateway usage counts back. Scope by metric.organizationId
    // (which is indexed on (organizationId, timestamp)).
    const results = await this.usageMetricRepository
      .createQueryBuilder('metric')
      .select('metric.gatewayId', 'gatewayId')
      .addSelect('COUNT(*)', 'totalRequests')
      .addSelect("SUM(CASE WHEN metric.status = 'success' THEN 1 ELSE 0 END)", 'successCount')
      .addSelect("SUM(CASE WHEN metric.status = 'error' THEN 1 ELSE 0 END)", 'errorCount')
      .where('metric.organizationId = :orgId', { orgId: organizationId })
      .andWhere('metric.type = :type', { type: MetricType.REQUEST_COUNT })
      .andWhere('metric.gatewayId IS NOT NULL')
      // Per-gateway usage is per MCP, UTCP and Skills gateway. A channel's
      // gateway (web chat, widget, messaging, A2A) is not a gateway to the
      // person reading this: it is on the agent's Channels tab.
      .andWhere(
        'EXISTS (SELECT 1 FROM gateways ug WHERE ug.id = metric."gatewayId" AND ug.type IN (:...gatewayProtocols))',
        { gatewayProtocols: [GatewayType.MCP, GatewayType.UTCP, GatewayType.SKILLS] },
      )
      .andWhere(inViewerScopeGateway('metric."gatewayId"'), { privateViewerId: callerId })
      .andWhere('metric.timestamp >= :since', { since })
      .groupBy('metric.gatewayId')
      .orderBy('COUNT(*)', 'DESC')
      .getRawMany();

    return results.map(r => ({
      gatewayId: r.gatewayId,
      totalRequests: parseInt(r.totalRequests, 10),
      successCount: parseInt(r.successCount, 10),
      errorCount: parseInt(r.errorCount, 10),
      successRate: r.totalRequests > 0
        ? Math.round((parseInt(r.successCount, 10) / parseInt(r.totalRequests, 10)) * 100)
        : 0,
    }));
  }

  async getLlmUsage(organizationId: string, timeframe: string, callerId: string) {
    if (!organizationId) {
      throw new Error('getLlmUsage requires organizationId');
    }
    const since = this.getTimeframeDate(timeframe);

    const sessions = await this.conversationRepository
      .createQueryBuilder('session')
      .select('session.providerId', 'providerId')
      .addSelect('COUNT(*)', 'sessionCount')
      .addSelect('SUM(session.messageCount)', 'totalMessages')
      .addSelect('SUM(session.totalInputTokens)', 'totalInputTokens')
      .addSelect('SUM(session.totalOutputTokens)', 'totalOutputTokens')
      .addSelect(sumCostSql('session', 'USD', 'cents'), 'totalCostDollars')
      .addSelect('SUM(session.toolCalls)', 'totalToolCalls')
      .where('session.organizationId = :orgId', { orgId: organizationId })
      .andWhere(`(session.providerId IS NULL OR ${inViewerScopeProvider('session."providerId"')})`, { privateViewerId: callerId })
      .andWhere('session.createdAt >= :since', { since })
      .groupBy('session.providerId')
      .getRawMany();

    // A provider charging in another currency than USD: its spend per
    // currency, in cents of each, beside the USD cents (common/money.ts).
    const foreign: Array<{ providerId: string | null; costs: Record<string, number> | string | null }> = await this.conversationRepository
      .createQueryBuilder('session')
      .select('session.providerId', 'providerId')
      .addSelect('session.costs', 'costs')
      .where('session.organizationId = :orgId', { orgId: organizationId })
      .andWhere(`(session.providerId IS NULL OR ${inViewerScopeProvider('session."providerId"')})`, { privateViewerId: callerId })
      .andWhere('session.createdAt >= :since', { since })
      .andWhere(`(session."costs" - 'USD') <> '{}'::jsonb`)
      .getRawMany()
      .catch(() => []);
    const otherByProvider = new Map<string | null, Record<string, number>>();
    for (const row of foreign ?? []) {
      otherByProvider.set(row.providerId, addCosts(otherByProvider.get(row.providerId), otherThanUsd(row.costs as any)));
    }

    return sessions.map(s => ({
      providerId: s.providerId,
      sessionCount: parseInt(s.sessionCount, 10),
      totalMessages: parseInt(s.totalMessages, 10),
      totalInputTokens: parseInt(s.totalInputTokens, 10),
      totalOutputTokens: parseInt(s.totalOutputTokens, 10),
      // The USD entry of the conversations' `costs` maps, whole dollars
      // (common/cost-sql.ts reads an older row's totalCost, which on a
      // conversation is cents, as cents). The field is named cents and the
      // LLM analytics tab divides by 100 before rendering.
      totalCostCents: Math.round(parseFloat(s.totalCostDollars || '0') * 100),
      otherCurrencyCents: costsInCents(otherByProvider.get(s.providerId)),
      totalToolCalls: parseInt(s.totalToolCalls, 10),
    }));
  }

  async getTimeline(organizationId: string, timeframe: string, granularity: string, callerId: string | null | undefined) {
    if (!organizationId) {
      throw new Error('getTimeline requires organizationId');
    }
    const since = this.getTimeframeDate(timeframe);
    const truncInterval = granularity === 'minute' ? 'minute' :
                          granularity === 'hour' ? 'hour' :
                          granularity === 'day' ? 'day' : 'hour';

    const results = await this.requestLogRepository
      .createQueryBuilder('log')
      .select(`date_trunc('${truncInterval}', log.timestamp)`, 'bucket')
      .addSelect('COUNT(*)', 'requests')
      .addSelect('SUM(CASE WHEN log.statusCode >= 400 THEN 1 ELSE 0 END)', 'errors')
      .addSelect('AVG(log.responseTime)', 'avgResponseTime')
      .where('log.organizationId = :orgId', { orgId: organizationId })
      .andWhere('log.timestamp >= :since', { since })
      // The same visible set as the overview tiles: another member's
      // private gateway or tool does not add to the buckets.
      .andWhere(visibleRequestLog('log'), { privateViewerId: callerId ?? null })
      .groupBy('bucket')
      .orderBy('bucket', 'ASC')
      .getRawMany();

    return results.map(r => ({
      timestamp: r.bucket,
      requests: parseInt(r.requests, 10),
      errors: parseInt(r.errors, 10),
      avgResponseTime: Math.round(parseFloat(r.avgResponseTime) || 0),
    }));
  }

  getAuditSummary(...args: Parameters<AnalyticsSummariesHelper['getAuditSummary']>) {
    return this.summaries.getAuditSummary(...args);
  }

  getAgentRunsSummary(...args: Parameters<AnalyticsSummariesHelper['getAgentRunsSummary']>) {
    return this.summaries.getAgentRunsSummary(...args);
  }


  exportData(...args: Parameters<AnalyticsExportHelper['exportData']>) {
    return this.exportHelper.exportData(...args);
  }

  private getTimeframeDate(timeframe: string): Date {
    const now = new Date();
    const match = timeframe.match(/^(\d+)(h|d|w|m)$/);
    if (!match) return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const value = parseInt(match[1], 10);
    const unit = match[2];

    switch (unit) {
      case 'h': return new Date(now.getTime() - value * 60 * 60 * 1000);
      case 'd': return new Date(now.getTime() - value * 24 * 60 * 60 * 1000);
      case 'w': return new Date(now.getTime() - value * 7 * 24 * 60 * 60 * 1000);
      case 'm': return new Date(now.getTime() - value * 30 * 24 * 60 * 60 * 1000);
      default: return new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    }
  }
}

/** A request log the viewer may count: not another member's private gateway or tool, nor a team one outside the viewer's teams. */
function visibleRequestLog(alias: string): string {
  return `${inViewerScopeGateway(`${alias}."gatewayId"`)} AND ${inViewerScopeTool(`${alias}."toolId"`)}`;
}

/** A session the viewer may count: not on a provider, agent or gateway outside the viewer's scope (private or team). */
function visibleConversation(alias: string): string {
  return (
    `${inViewerScopeProvider(`${alias}."providerId"`)} AND ` +
    `${inViewerScopeAgent(`${alias}."agentId"`)} AND ` +
    `${inViewerScopeGateway(`${alias}."gatewayId"`)}`
  );
}
