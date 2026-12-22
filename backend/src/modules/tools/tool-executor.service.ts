import { isNoAccessError, noAccessMessage } from './tool-no-access';
/**
 * Orchestrator for tool execution. Slim dispatcher — the heavy
 * per-type lifting lives in ./executors/*. This used to be a
 * 1,866-line monolith that mixed dispatch, HTTP plumbing, GraphQL
 * plumbing, SOAP templating, SDK sandboxing, LLM call building,
 * cache management, rate-limit bookkeeping, credential resolution,
 * and metrics persistence in one class. It was impossible to audit
 * in one pass and it was hiding four distinct security bugs
 * (pagination SSRF, JSON template injection, CRLF header injection,
 * metrics race). The refactor split concerns into:
 *
 *   - executors/tool-http.executor.ts     — HTTP family + pagination
 *   - executors/tool-protocol.executor.ts — GraphQL/SOAP/gRPC
 *   - executors/tool-script.executor.ts   — LLM/SDK/custom code
 *   - services/tool-auth.service.ts       — credential application
 *   - tool-execution-utils.ts             — pure helpers (fixes live here)
 *   - tool-execution.types.ts             — shared interfaces
 *
 * Public API (what other services import from this file) is
 * unchanged: the `ToolExecutorService` class and every interface
 * that used to live here are still exported from the same module
 * path. Types are re-exported below so no caller needs to update
 * its import path.
 */
import { Injectable, Logger, BadRequestException, Optional, ForbiddenException, Inject } from '@nestjs/common';
import { PluginManagerService } from '../plugins/plugin-manager.service';
import { PluginHookType } from '../plugins/types/plugin.types';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import * as Redis from 'ioredis';
import { InjectRedis } from '@nestjs-modules/ioredis';

import { Tool, ToolStatus } from '../../entities/tool.entity';
import { ApiType } from '../../entities/api.entity';
import { ToolExecution } from '../../entities/tool-execution.entity';
import { GatewayTool } from '../../entities/gateway-tool.entity';
import { User } from '../../entities/user.entity';
import { sanitizeToolParameters } from '../../common/security/input-sanitizer';
import { executableInputs, httpBodyInputs, workspacePathInputs } from './tool-executable-inputs';
import { escapesWorkspace } from '../runner/runner-capabilities';
import type { StepMachine } from '../../entities/agent-run.entity';
import { ToolApprovalGateService, hitDetail } from './tool-approval-gate.service';
import { verifyToolIntegrity } from '../../common/security/tool-integrity';
import { decideToolCaller } from '../../common/security/gateway-tool-permissions';
import { AuditLogService } from '../audit-log/audit-log.service';

import {
  ToolExecutionOptions,
  ToolExecutionResult,
  GraphQLRequest,
  SOAPRequest,
} from './tool-execution.types';
import { sleep } from './tool-execution-utils';
import { ToolHttpExecutor } from './executors/tool-http.executor';
import { ToolProtocolExecutor } from './executors/tool-protocol.executor';
import { ToolScriptExecutor } from './executors/tool-script.executor';
import { ToolCacheRateLimitHelper } from './tool-cache-rate-limit.helper';
import { ToolStatsHelper } from './tool-stats.helper';
import { RunnerCallService, RunnerCallError } from '../runner/runner-call.service';
import { RunWorkspaceService } from '../runner/run-workspace.service';
import { runnerCallWait } from '../runner/runner-capabilities';
import { getRequestContext } from '../../common/request-context';
import { CanonicalMemoryService } from '../memory/canonical/canonical-memory.service';
import { McpSourcesService } from '../mcp-sources/mcp-sources.service';
import { McpClientError } from '../mcp-sources/mcp-client.service';
import { ExecutionAccessService, userPrincipal } from '../../common/authorization/execution-access.service';
import { isServableGatewayTool } from '../gateways/gateway-servable';
import { HOSTED_DISPATCH, type HostedDispatch, MACHINE_FAILED, WORKSPACE_BUSY, WORKSPACE_WAKING, isWaitingForMachine, machineProblem } from '../runner/hosted-dispatch';
import { withSafeResponseHeaders } from './executors/safe-response-headers';
import { readOnlyRunnerRefusal } from '../runner/read-only-shell';
// Re-export shared types so existing callers keep working with
// `import { ToolExecutionResult, ToolExecutionOptions } from '…/tool-executor.service'`.
export {
  ToolExecutionOptions,
  ToolExecutionResult,
  GraphQLRequest,
  SOAPRequest,
};

export { isNoAccessError, noAccessMessage } from './tool-no-access';
/** Back off for `ms`, or less if `signal` aborts first. */
function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    sleep(ms).then(done, done);
  });
}

@Injectable()
export class ToolExecutorService {
  private readonly logger = new Logger(ToolExecutorService.name);

  constructor(
    @InjectRepository(Tool)
    private readonly toolRepository: Repository<Tool>,
    @InjectRepository(ToolExecution)
    private readonly toolExecutionRepository: Repository<ToolExecution>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRedis() private readonly redis: Redis.Redis,
    private readonly httpExecutor: ToolHttpExecutor,
    private readonly protocolExecutor: ToolProtocolExecutor,
    private readonly scriptExecutor: ToolScriptExecutor,
    private readonly auditLogService: AuditLogService,
    private readonly cacheRateLimit: ToolCacheRateLimitHelper,
    private readonly stats: ToolStatsHelper,
    private readonly runnerCalls: RunnerCallService,
    private readonly memoryService: CanonicalMemoryService,
    private readonly mcpSources: McpSourcesService,
    // The reader for `gateway_tools.securityPolicy`. Placed here, after the
    // other required dependencies and before the optional plugin manager,
    // so the positional spec harnesses keep the same order for everything
    // that came before it.
    @InjectRepository(GatewayTool)
    private readonly gatewayToolRepository: Repository<GatewayTool>,
    // Optional and last: PluginsModule is @Global(), but the spec harnesses
    // for this service construct it positionally, and a plugin pipeline that
    // is absent must not stop a tool running.
    @Optional() private readonly pluginManager?: PluginManagerService,
    // The team/private execution gate. @Optional() only so the positional
    // spec harnesses keep their order; unlike the plugin manager its
    // absence is not tolerated -- executeTool refuses to run anything
    // without it. ToolsModule imports AuthorizationModule, which provides it.
    @Optional() private readonly executionAccess?: ExecutionAccessService,
    // Workspaces for agent runs whose runner tool needs one and names none.
    // @Optional() only so the positional spec harnesses keep their order;
    // without it such a call is told it needs a workspaceId.
    @Optional() private readonly runWorkspaces?: RunWorkspaceService,
    // Approval policies' amount rules, checked before any call runs.
    // Optional for the positional unit tests; Nest always provides it.
    @Optional() private readonly approvalGate?: ToolApprovalGateService,
    // Hosted environments (HostedRunnersModule, @Global). Optional: without
    // it an environment's tool is refused with a plain sentence.
    @Optional() @Inject(HOSTED_DISPATCH) private readonly hostedDispatch?: HostedDispatch,
  ) {}

  // ─── Public entry point ────────────────────────────────────────

  async executeTool(
    toolId: string,
    parameters: Record<string, any>,
    options: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    // The executors keep only safe upstream headers; this holds for any
    // result that reaches a caller (a cached one, a runner's), too.
    const result = withSafeResponseHeaders(await this.executeToolUnfiltered(toolId, parameters, options));
    // An answer that leaves almyty for an outside caller -- a gateway client
    // calling the tool itself, with no agent run of the organization's own
    // behind it -- has personal data hidden when the organization asks for
    // it (the PII filter). An agent's own run gets the real answer: it is
    // the tool's input to the next step, and inputs are never rewritten.
    if (!options.gatewayId || options.runId || result?.data === undefined) return result;
    return { ...result, data: await this.hidePersonalData(result.data, options, toolId) };
  }

  /**
   * Personal data hidden by the organization's PII filter (enabled, or
   * enforced by its compliance policy), for what is kept or handed out:
   * execution records, the audit log and answers to outside callers. Never
   * for what a tool receives. Unchanged when no filter applies.
   */
  async hidePersonalData<T>(data: T, options: Pick<ToolExecutionOptions, 'organizationId' | 'userId'>, toolId?: string): Promise<T> {
    if (!this.pluginManager || data === undefined || data === null) return data;
    try {
      const filtered = await this.pluginManager.executeHook(PluginHookType.DATA_FILTER, {
        hookType: PluginHookType.DATA_FILTER,
        organizationId: options.organizationId,
        userId: options.userId,
        requestId: `filter-${toolId ?? 'data'}-${Date.now()}`,
        data,
        metadata: {
          timestamp: new Date().toISOString(),
          plugin: { id: '', name: '', version: '' },
          execution: { attempt: 1, timeout: 0, startTime: Date.now() },
        },
      });
      return (filtered.data === undefined ? data : filtered.data) as T;
    } catch (error: any) {
      this.logger.warn(`PII filter on stored data failed: ${error?.message ?? error}`);
      return data;
    }
  }

  /**
   * The execution record, with personal data hidden in what is stored.
   *
   * A call told to wait for its hosted machine (`workspace_waking` while it
   * starts inside its wake budget, `workspace_busy` while another job has
   * the folder) has not run and has not failed: it is retried as the same
   * call. Recording each answer wrote an error row to the audit log on
   * every retry of a cold start and dragged the tool's success rate down.
   * The wait shows in the hosted runner's own transitions (audited once
   * each); the call is recorded once, when it runs or when the machine
   * did not come up.
   */
  private async recordFiltered(
    tool: Tool,
    parameters: Record<string, any>,
    result: ToolExecutionResult,
    options: ToolExecutionOptions,
    metadata: { cached: boolean; executionTime: number; retryCount: number },
  ): Promise<void> {
    if (isWaitingForMachine(result)) return;
    const [storedParams, storedData] = await Promise.all([
      this.hidePersonalData(parameters, options, tool.id),
      this.hidePersonalData(result?.data, options, tool.id),
    ]);
    await this.stats.recordExecution(tool, storedParams, { ...result, data: storedData }, options, metadata);
  }

  private async executeToolUnfiltered(
    toolId: string,
    parameters: Record<string, any>,
    options: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    let retryCount = 0;
    let cached = false;
    let rateLimited = false;
    let notFound = false;

    // `_approvalId` is not the tool's: it is the approval a held call was
    // given, sent back by a caller asking for the outcome (see the amount
    // rules below). It never reaches the tool or its fingerprint.
    let retryApprovalId: string | null = null;
    if (parameters && typeof parameters === 'object' && typeof (parameters as any)._approvalId === 'string') {
      const { _approvalId, ...rest } = parameters as Record<string, any>;
      retryApprovalId = _approvalId;
      parameters = rest;
    }

    // Short-circuit before any DB work if the caller already aborted
    // (e.g. the HTTP request was cancelled between queueing and
    // dispatch). Saves a tool load + audit write.
    if (options.signal?.aborted) {
      return this.abortedResult(startTime);
    }

    try {
      if (!options.organizationId) {
        notFound = true;
        throw new Error('Tool not found');
      }

      // Load the tool scoped to the caller's org. Without this filter
      // a user in org A with `use_tools` could execute any tool in
      // org B just by passing toolId — running HTTP requests against
      // that org's configured APIs, spending their credentials, and
      // returning the response. `options.organizationId` must be the
      // authenticated caller's currentOrganizationId; callers must
      // not forward a client-supplied value.
      const tool = await this.toolRepository.findOne({
        where: { id: toolId, organizationId: options.organizationId },
        relations: { operation: { api: true }, api: true, inputSchema: true, outputSchema: true },
      });

      if (!tool) {
        notFound = true;
        throw new Error('Tool not found');
      }

      // Team and private scope are an execution boundary, whichever surface
      // the call came through (REST, an agent run, a gateway, MCP, a nested
      // tools.invoke). The call is authorized against the principal the run
      // inherited -- not against whoever the tool's own row names -- by the
      // one shared check every executor uses. Answered exactly as a missing
      // tool, and before anything else about the tool (its status, its
      // gateway access list) is revealed; nothing is recorded against it.
      if (!this.executionAccess) {
        // Fail closed: an executor wired without the check runs nothing.
        throw new Error('Tool execution access check is not configured');
      }
      // Resolved once and written back onto the options, so everything this
      // call starts (a sandboxed tools.invoke) inherits the same scope.
      options = { ...options, principal: options.principal ?? userPrincipal(options.userId) };
      try {
        await this.executionAccess.assertCanExecute(options.principal!, tool, 'Tool');
        // The API behind the tool is part of what runs: its base URL and the
        // credentials bound to it. A generated tool carries its API's scope
        // (generatedToolScope), but a hand-made tool on a team or private
        // API does not, so the principal must be able to use the API too;
        // refused as a missing tool, like the tool itself.
        const api = tool.api ?? tool.operation?.api;
        if (api && (api.visibility ?? 'org') !== 'org') {
          await this.executionAccess.assertCanExecute(options.principal!, api, 'Tool');
        }
      } catch {
        notFound = true;
        throw new Error('Tool not found');
      }

      // Resolve the gateway tool -- whether the gateway serves it at all, its
      // security policy and its access list -- before dispatch.
      //
      // A call that arrived through a gateway runs only a tool that gateway
      // serves: attached, switched on, active and within the gateway's scope,
      // decided by `isServableGatewayTool`, the predicate every protocol
      // builds its listing from. The protocol handlers resolve against that
      // set before they get here; this is the backstop for one that forgets,
      // answered exactly as a missing tool. A nested tools.invoke carries its
      // caller's gatewayId for the policy and access list below but is not
      // itself a gateway call: the published tool composing other tools is
      // what the gateway serves.
      //
      // `gateway_tools.securityPolicy` had a column, a PATCH endpoint and a
      // dashboard form, and no reader anywhere in backend/src: a user could
      // set allowed domains, require-HTTPS and a max response size, watch it
      // save, and have every setting ignored on the next call. This is where
      // it is read; the executors enforce it at each outbound request.
      //
      // `gateway_tools.permissions` was the same story one column over.
      // GatewayTool.hasPermission() implemented allowedUsers, allowedRoles,
      // allowedOrganizations and requiredScopes, the PATCH endpoint accepted
      // all four, and nothing in src or ee ever called the method -- so a
      // tool restricted to two named users answered anyone who could reach
      // the gateway.
      //
      // Only the gateway paths carry a gatewayId, which is correct: both are
      // scoped to one tool on one gateway, and a direct API call or an agent
      // node that did not come through a gateway is not governed by them. A
      // caller that already holds the row can pass `securityPolicy` itself
      // (including explicit `null`) to skip re-reading that field, but the
      // access list is always read here: an access control a caller can opt
      // out of by passing one unrelated argument is not an access control.
      //
      // A nested `tools.invoke` call carries the gatewayId (and scopes) of
      // the call that made it, so the nested tool's own row on that gateway
      // -- access list and policy -- is read here like any other. Where
      // that row has no policy, the calling tool's policy
      // (`inheritedSecurityPolicy`) still applies.
      let gatewayTool: GatewayTool | null = null;
      if (options.gatewayId) {
        gatewayTool = await this.gatewayToolRepository.findOne({
          where: { gatewayId: options.gatewayId, toolId: tool.id },
          select: { id: true, isActive: true, securityPolicy: true, permissions: true, transformations: true, gateway: { id: true, visibility: true, teamId: true, ownerUserId: true } },
          relations: { gateway: true },
        });
        if (!options.invocation && !isServableGatewayTool(gatewayTool && Object.assign(gatewayTool, { tool }))) {
          notFound = true;
          throw new Error('Tool not found');
        }
        if (options.securityPolicy === undefined) {
          options = {
            ...options,
            securityPolicy: gatewayTool?.securityPolicy ?? options.inheritedSecurityPolicy ?? null,
          };
        }
      } else if (options.securityPolicy === undefined && options.inheritedSecurityPolicy) {
        options = { ...options, securityPolicy: options.inheritedSecurityPolicy };
      }

      if (tool.status !== ToolStatus.ACTIVE) {
        throw new Error(`Tool is ${tool.status}, cannot execute`);
      }

      // User permission check (skipped for MCP unauthenticated sessions,
      // where gateway-level auth handles access control).
      let membershipRoles: string[] = [];
      if (options.userId) {
        const user = await this.userRepository.findOne({
          where: { id: options.userId },
          relations: { organizationMemberships: true },
        });

        if (!user?.hasPermissionInOrganization(options.organizationId, 'use_tools')) {
          throw new Error('User does not have permission to use tools in this organization');
        }

        membershipRoles = (user.organizationMemberships ?? [])
          .filter((m) => m.organizationId === options.organizationId)
          .map((m) => m.role);
      }

      // The per-tool access list, if this gateway tool has one. Absent
      // permissions means "no restriction" so this changes nothing for a
      // tool nobody has narrowed. An anonymous MCP session reaching a tool
      // with an explicit allowedUsers list is refused, which is the point
      // of writing the list. Decided by the pure function rather than the
      // entity method so it works on whatever the repository returned.
      const access = decideToolCaller(gatewayTool?.permissions, {
        userId: options.userId,
        roles: membershipRoles,
        organizationId: options.organizationId,
        scopes: options.scopes,
      });
      if (!access.allowed) {
        throw new Error(`Refused by this gateway tool's permissions: ${access.reason}`);
      }

      // Apply this gateway tool's input mapping before anything reads the
      // parameters. It renames the caller-facing keys the gateway
      // advertises (getEffectiveParameters) to the keys the underlying
      // tool declares, so it has to run ahead of schema validation, the
      // cache key and dispatch alike -- otherwise the rename would be
      // validated against the wrong schema and cached under the wrong key.
      if (gatewayTool?.transformations?.inputMapping) {
        parameters = gatewayTool.transformInput(parameters);
      }


      // Parameter schema validation (if the tool has one).
      const validation = await this.stats.validateParameters(tool, parameters);
      if (!validation.isValid) {
        throw new BadRequestException(`Invalid parameters: ${validation.errors.join(', ')}`);
      }

      // Parameter sanitization — catches prototype pollution / NoSQL
      // operator injection / obvious script payloads. A shell tool's
      // command and its stdin are exempt from the command-injection and
      // path-traversal patterns here and in the security scanner below, and
      // its cwd from the path-traversal pattern; a cwd that leaves the
      // workspace root is refused outright (tool-executable-inputs.ts).
      // What an HTTP or API tool sends as its request body (a comment, a
      // description) is data for the API and skips the command-injection
      // patterns too; its path, query and header inputs do not.
      const execInputs = executableInputs(tool);
      const pathInputs = workspacePathInputs(tool);
      const bodyInputs = httpBodyInputs(tool, parameters);
      for (const key of pathInputs) {
        const value = parameters?.[key];
        if (typeof value === 'string' && escapesWorkspace(value)) {
          throw new BadRequestException(`Parameter security violation: ${key} "${value}" leaves the workspace root`);
        }
      }
      const sanitization = sanitizeToolParameters(parameters, { executableInputs: execInputs, pathInputs, bodyInputs });
      if (!sanitization.safe) {
        this.logger.warn(
          `Blocked dangerous parameters for tool ${tool.name}: ${sanitization.warnings.join('; ')}`,
        );
        throw new BadRequestException(
          `Parameter security violation: ${sanitization.warnings.filter(w => w.startsWith('[block]')).join('; ')}`,
        );
      }
      if (sanitization.warnings.length > 0) {
        this.logger.warn(
          `Parameter warnings for tool ${tool.name}: ${sanitization.warnings.join('; ')}`,
        );
      }

      // Plugins. Every built-in plugin -- pii-filter, security-scanner,
      // rate-limiter, request-logger, performance-monitor -- was registered
      // and then invoked by nothing: executeHook had no callers anywhere in
      // src or ee, so the EE compliance pack's "enforced org-wide" plugins
      // never ran on a single request and the security counters documented
      // as emitted here were always zero.
      //
      // A disabled plugin is still skipped inside executeHook, so wiring
      // this changes nothing until an organization enables one or a
      // compliance policy enforces it.
      if (this.pluginManager) {
        const hooked = await this.pluginManager.executeHook(PluginHookType.PRE_TOOL_EXECUTION, {
          hookType: PluginHookType.PRE_TOOL_EXECUTION,
          organizationId: options.organizationId,
          userId: options.userId,
          requestId: `tool-${tool.id}-${startTime}`,
          data: parameters,
          metadata: {
            timestamp: new Date().toISOString(),
            plugin: { id: '', name: '', version: '' },
            execution: { attempt: 1, timeout: 0, startTime },
            tool: { id: tool.id, name: tool.name, executableInputs: execInputs, pathInputs, bodyInputs },
          },
        });
        const halted = hooked.metadata.halted as
          | { pluginName: string; code: string; message: string }
          | undefined;
        if (halted) {
          // A plugin that stops the chain is refusing the call. Throwing is
          // the only honest response: returning a success result with the
          // original parameters would run the tool the plugin just blocked.
          throw new ForbiddenException({ code: halted.code, message: halted.message });
        }
        // A filter plugin's whole purpose is to rewrite what gets sent, so
        // the rewritten parameters have to be what the tool, the cache key
        // and the execution record all see -- not just a local copy.
        if (hooked.data !== undefined) parameters = hooked.data;
      }

      // Approval policies' amount rules: "ask before issue_refund when
      // amount is over 500". Checked on the parameters the tool would
      // actually receive (after the gateway's mapping and any filter
      // plugin), and before the cache, so a cached answer cannot stand in
      // for a call nobody approved. A held call does not run. Only an
      // approval raised for this very call -- same tool, same parameters --
      // lets it through.
      //
      // Who asks the person depends on the caller. The autonomous runtime
      // can pause its run, so it asks itself (`holdForApproval: 'caller'`)
      // and calls again with `approvedGate`. Every other caller -- a
      // workflow agent, a gateway or MCP client, the Test button -- cannot
      // wait, so the call is held here: it waits in Approvals, the caller
      // is told it is waiting (with the approval id), and once approved it
      // runs exactly as asked (ToolApprovalGateService.runHeld). A caller
      // that calls again with `_approvalId` gets the state, or the result.
      if (this.approvalGate) {
        const gateContext = {
          organizationId: options.organizationId,
          userId: options.userId ?? null,
          agentId: options.agentId ?? getRequestContext()?.agentId ?? null,
          runId: options.runId ?? getRequestContext()?.runId ?? null,
          teamId: options.agentTeamId,
        };
        const hit = await this.approvalGate.check(tool, parameters, gateContext);
        if (hit) {
          const approved =
            !!options.approvedGate?.approvalId &&
            (await this.approvalGate.approved(options.approvedGate.approvalId, hit, options.organizationId));
          if (!approved) {
            const answer = (error: string, extra: Partial<ToolExecutionResult> = {}): ToolExecutionResult => ({
              success: false,
              error,
              executionTime: Date.now() - startTime,
              cached,
              rateLimited,
              retryCount,
              approvalRequired: hit,
              ...extra,
            });
            const why = hitDetail(hit);
            if (options.holdForApproval === 'caller') {
              if (!options.approvedGate) await this.approvalGate.record(hit, gateContext, 'held');
              return answer(`Needs approval: ${hit.summary} (${why}). The call was not made.`);
            }
            // The caller came back with the approval id it was given.
            if (retryApprovalId) {
              const state = await this.approvalGate.stateOf(retryApprovalId, hit, options.organizationId);
              if (state?.status === 'done') return { ...(state.result as ToolExecutionResult), executionTime: Date.now() - startTime, cached: false, rateLimited: false, retryCount: 0, approvalId: retryApprovalId };
              if (state?.status === 'refused') {
                return answer(`Not approved: ${state.reason}. The call was not made.`, { approvalId: retryApprovalId, approvalStatus: 'rejected' });
              }
              if (state?.status === 'waiting') {
                return answer(`Waiting for approval: ${hit.summary} (${why}). It runs once a person approves it in Approvals; call again with _approvalId "${retryApprovalId}" for the result.`, { approvalId: retryApprovalId, approvalStatus: 'pending' });
              }
              // Another call's approval id, or an unknown one: this call is asked about on its own.
            }
            const held = await this.approvalGate.hold(tool, parameters, hit, gateContext, {
              userId: options.userId ?? null,
              principal: options.principal ?? null,
              gatewayId: options.gatewayId ?? null,
              scopes: options.scopes ?? null,
              runnerLabels: options.runnerLabels ?? null,
              pinnedRunnerId: options.pinnedRunnerId ?? null,
              environmentId: options.environmentId ?? null,
              agentTeamId: options.agentTeamId ?? null,
            });
            return answer(
              `Waiting for approval: ${hit.summary} (${why}). The call was not made yet; it runs once a person approves it in Approvals` +
                (held ? `. Call again with _approvalId "${held.id}" for the result.` : '.'),
              { approvalId: held?.id, approvalStatus: 'pending' },
            );
          }
          await this.approvalGate.record(hit, gateContext, 'approved');
        }
      }

      // Tool integrity: refuse to execute if the stored definitionHash
      // no longer matches the current definition. Catches tampered
      // tool rows at execution time.
      if (tool.definitionHash) {
        const integrity = verifyToolIntegrity(tool, tool.definitionHash);
        if (!integrity.valid) {
          this.logger.error(
            `Tool integrity check FAILED for ${tool.name} (${tool.id}). Stored hash does not match current definition.`,
          );
          throw new BadRequestException(
            'Tool integrity verification failed. The tool definition may have been tampered with.',
          );
        }
      }

      // Rate limit.
      if (!options.skipRateLimit) {
        const rateLimitResult = await this.cacheRateLimit.checkRateLimit(tool, options);
        if (rateLimitResult.limited) {
          rateLimited = true;
          return {
            success: false,
            error: `Rate limit exceeded: ${rateLimitResult.message}`,
            executionTime: Date.now() - startTime,
            cached,
            rateLimited,
            retryCount,
          };
        }
      }

      // Cache lookup: within this run, unless the tool shares its answers (cacheScope).
      const cacheScope = ToolCacheRateLimitHelper.cacheScope(tool, options.runId);
      if (!options.skipCache && tool.configuration?.cache?.enabled && cacheScope) {
        const cachedResult = await this.cacheRateLimit.getCachedResult(tool, parameters, cacheScope);
        if (cachedResult) {
          cached = true;
          await this.recordFiltered(tool, parameters, cachedResult, options, {
            cached: true,
            executionTime: Date.now() - startTime,
            retryCount: 0,
          });
          return this.applyOutputTransform(gatewayTool, {
            ...cachedResult,
            cached: true,
            rateLimited: false,
            retryCount: 0,
            executionTime: Date.now() - startTime,
          });
        }
      }

      // Second abort check before dispatch. validation / rate-limit /
      // cache all run synchronously or via short Redis ops, so this
      // is the last meaningful chance to bail before a potentially
      // long-running outbound HTTP call.
      if (options.signal?.aborted) {
        return this.abortedResult(startTime);
      }

      // ── Dispatch to the right executor ──────────────────────────

      let result: ToolExecutionResult | undefined;

      // runnerConfig wins before any other dispatch path. The presence
      // of runnerConfig is the signal that this tool is owned by a
      // registered runner; falling through to the script/HTTP paths
      // would invoke executors that have no idea what to do with it.
      if (tool.runnerConfig) {
        result = await this.executeRunnerCall(tool, parameters, options);
      } else if (tool.memoryConfig) {
        result = await this.executeMemoryCall(tool, parameters, options);
      } else if (tool.configuration?.mcp) {
        result = await this.executeMcpCall(tool, parameters, options);
      } else if (tool.llmConfig?.providerId && tool.llmConfig?.promptTemplate) {
        result = await this.scriptExecutor.executeLlm(tool, parameters, options);
      } else if (tool.sdkConfig) {
        result = await this.scriptExecutor.executeSdk(tool, parameters, options);
      } else if (tool.code) {
        result = await this.scriptExecutor.executeCustomCode(tool, parameters, options);
      } else if (tool.httpConfig) {
        result = await this.httpExecutor.executeHttpConfig(tool, parameters, options);
      } else if (tool.graphqlConfig) {
        result = await this.protocolExecutor.executeGraphQLConfig(tool, parameters, options);
      } else if (tool.soapConfig) {
        result = await this.protocolExecutor.executeSOAPConfig(tool, parameters, options);
      } else if (tool.grpcConfig) {
        result = await this.protocolExecutor.executeGrpcConfig(tool, parameters, options);
      }

      if (result !== undefined) {
        // Cache successful config-based tool results.
        if (tool.configuration?.cache?.enabled && cacheScope && result.success) {
          await this.cacheRateLimit.cacheResult(tool, parameters, result, cacheScope);
        }
        await this.recordFiltered(tool, parameters, result, options, {
          executionTime: result.executionTime ?? Date.now() - startTime,
          cached,
          retryCount: 0,
        });
        return this.applyOutputTransform(gatewayTool, { ...result, cached, rateLimited, retryCount: 0 });
      }

      // Legacy API-operation path (spec-imported tools without a
      // structured *Config). Supports exponential-backoff retries.
      // A tool that declares its own retry count knows something the
      // caller does not (a flaky upstream, a slow cold start), so it
      // wins over the agent-level budget. Order matters: caller default
      // first would silently discard every per-tool override.
      const maxRetries = tool.configuration?.retries ?? options.retries ?? 3;
      let lastError: Error | undefined;

      while (retryCount <= maxRetries) {
        try {
          const opResult = await this.executeOperation(tool, parameters, options);

          if (tool.configuration?.cache?.enabled && cacheScope && opResult.success) {
            await this.cacheRateLimit.cacheResult(tool, parameters, opResult, cacheScope);
          }

          await this.recordFiltered(tool, parameters, opResult, options, {
            cached: false,
            executionTime: Date.now() - startTime,
            retryCount,
          });

          return this.applyOutputTransform(gatewayTool, {
            ...opResult,
            executionTime: Date.now() - startTime,
            cached,
            rateLimited,
            retryCount,
          });
        } catch (error: any) {
          lastError = error;
          retryCount++;

          // A cancelled or timed-out caller is not retried. The abort
          // surfaces here as a failed attempt, and the loop used to back off
          // and try again -- 2s, 4s, 8s with the default three retries --
          // against a signal that was already aborted, holding the cancelled
          // run's layer open for up to fourteen seconds.
          if (options.signal?.aborted) break;
          // No access to the account the tool signs in with: trying again
          // changes nothing, and the answer has to say so plainly instead
          // of looking like an empty result.
          if (isNoAccessError(error)) break;

          if (retryCount <= maxRetries) {
            const delay = Math.pow(2, retryCount) * 1000;
            this.logger.warn(
              `Tool execution failed, retrying in ${delay}ms (attempt ${retryCount}/${maxRetries}): ${error.message}`,
            );
            await sleepUnlessAborted(delay, options.signal);
            if (options.signal?.aborted) break;
          }
        }
      }

      const noAccess = isNoAccessError(lastError);
      const failureResult: ToolExecutionResult = {
        success: false,
        error: noAccess
          ? noAccessMessage(tool.api?.name ?? tool.operation?.api?.name ?? tool.name)
          : `Execution failed after ${retryCount} attempts: ${lastError?.message ?? 'unknown'}`,
        ...(noAccess ? { noAccess: true } : {}),
        executionTime: Date.now() - startTime,
        cached,
        rateLimited,
        retryCount,
      };
      await this.recordFiltered(tool, parameters, failureResult, options, {
        cached: false,
        executionTime: Date.now() - startTime,
        retryCount,
      });

      return failureResult;
    } catch (error: any) {
      this.logger.error(`Tool execution error: ${error.message}`, error.stack);

      const errorResult: ToolExecutionResult = {
        success: false,
        error: error.message,
        executionTime: Date.now() - startTime,
        cached,
        rateLimited,
        retryCount,
        // Missing and refused are one answer, so a caller can turn it into
        // a 404 without being able to tell the two apart.
        ...(notFound ? { notFound: true } : {}),
      };

      try {
        // Scope to the caller's org here too — otherwise the error
        // path would load a cross-org tool just to write an audit
        // record against it, confirming the tool's existence and
        // polluting its execution stats.
        if (options.organizationId && !notFound) {
          const tool = await this.toolRepository.findOne({
            where: { id: toolId, organizationId: options.organizationId },
          });
          if (tool) {
            await this.recordFiltered(tool, parameters, errorResult, options, {
              cached: false,
              executionTime: Date.now() - startTime,
              retryCount,
            });
          }
        }
      } catch (recordError: any) {
        this.logger.error(`Failed to record failed execution: ${recordError.message}`);
      }

      return errorResult;
    }
  }

  /**
   * Apply `gateway_tools.transformations.outputMapping` to a successful
   * result before it leaves the executor.
   *
   * `transformations` had a column, both halves of the gateway-tool DTO
   * (create and PATCH), an entry in UPDATABLE_GATEWAY_TOOL_FIELDS and a
   * copy in gateway-tool-transfer -- and `transformInput`/`transformOutput`
   * had no caller anywhere in src or ee. The entity methods were unit
   * tested in isolation, which is why this survived: the mapping was
   * saved, echoed back by the API, and then dropped on every call.
   *
   * Scoped to the gateway paths, like securityPolicy and permissions: the
   * mapping belongs to one tool on one gateway, so a direct API call or
   * an agent node that never came through a gateway is not rewritten by
   * it. A failed result is returned untouched -- an error payload is not
   * the tool's output and renaming its fields would only obscure it.
   *
   * `headerMapping` is still read by nothing. Unlike the two mappings
   * here, it has no entity method and no obvious seam: outbound headers
   * are assembled per executor, under the security policy's allowed-host
   * and HTTPS checks, so wiring it is a deliberate change to what leaves
   * the process rather than a rename of an existing payload. Left
   * unimplemented on purpose; see GatewayTool.transformations.
   */
  private applyOutputTransform(
    gatewayTool: GatewayTool | null,
    result: ToolExecutionResult,
  ): ToolExecutionResult {
    if (!gatewayTool?.transformations?.outputMapping || !result.success) return result;
    return { ...result, data: gatewayTool.transformOutput(result.data) };
  }

  // ─── Legacy operation-based dispatch ───────────────────────────

  private async executeOperation(
    tool: Tool,
    parameters: Record<string, any>,
    options: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    // A tool reaches this legacy path only when none of the structured
    // *Config dispatch branches matched. If it also has no operation/api
    // (e.g. a custom tool whose config was never set or was lost), the old
    // `tool.operation!` assertion crashed with a cryptic
    // "Cannot read properties of null (reading 'api')" that surfaced into
    // agent runs. Fail with a clear, typed error instead of a null-deref.
    const operation = tool.operation;
    if (!operation || !operation.api) {
      throw new BadRequestException(
        `Tool '${tool.name}' has no executable configuration ` +
          `(no HTTP/JS/GraphQL/SOAP/gRPC/model/SDK/runner config and no imported API operation). ` +
          `Re-import its API or set a tool configuration.`,
      );
    }
    const api = operation.api;

    switch (api.type) {
      case ApiType.OPENAPI:
        return this.httpExecutor.executeRestOperation(tool, operation, api, parameters, options);
      case ApiType.GRAPHQL:
        return this.protocolExecutor.executeGraphQLOperation(
          tool,
          operation,
          api,
          parameters,
          options,
        );
      case ApiType.SOAP:
        return this.protocolExecutor.executeSOAPOperation(
          tool,
          operation,
          api,
          parameters,
          options,
        );
      case ApiType.GRPC:
        return this.protocolExecutor.executeProtobufOperation(
          tool,
          operation,
          api,
          parameters,
          options,
        );
      default:
        throw new Error(`Unsupported API type: ${api.type}`);
    }
  }

  getToolExecutionStats(...args: Parameters<ToolStatsHelper['getToolExecutionStats']>) {
    return this.stats.getToolExecutionStats(...args);
  }

  /**
   * Dispatch a runner-backed tool. Maps RunnerCallError codes onto
   * ToolExecutionResult so the caller (controllers, agent runtime,
   * MCP handlers) sees uniform shape regardless of how dispatch
   * failed.
   *
   * Workspace handling: a tool whose runnerConfig.requiresWorkspace is
   * true runs inside a workspace. The caller may name one
   * (parameters.workspaceId). An agent run that names none gets one on
   * the runner the call goes to, made and reused for the rest of the run
   * by RunWorkspaceService; failing to get one is the call's error. Any
   * other caller with no workspaceId is told it needs one.
   */
  private async executeRunnerCall(
    tool: Tool,
    parameters: Record<string, any>,
    options: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const cfg = tool.runnerConfig!;
    // A read-only run (an explorer's) holds a runner's shell only behind the
    // read-only command policy, checked here, before anything is dispatched.
    if (options.readOnly) {
      const refused = readOnlyRunnerRefusal(cfg.method, parameters);
      if (refused) {
        return { success: false, error: refused, executionTime: Date.now() - startTime, cached: false, rateLimited: false, retryCount: 0 };
      }
    }
    let workspaceId = typeof parameters.workspaceId === 'string' ? parameters.workspaceId : undefined;
    const scope = getRequestContext();
    // The run whose workspace this call works in: a workflow sub-agent's is
    // its top-level run's (workspaceRunId); an autonomous child run's parent
    // chain is walked by RunWorkspaceService.
    const runId = options.runId ?? scope?.workspaceRunId ?? scope?.runId ?? null;

    if (cfg.requiresWorkspace && !workspaceId && !(runId && this.runWorkspaces) && !(cfg.environmentId ?? options.environmentId)) {
      return {
        success: false,
        error: `Tool '${tool.name}' requires a workspaceId parameter; runner-backed methods scoped to a workspace cannot run without one.`,
        executionTime: Date.now() - startTime,
        cached: false,
        rateLimited: false,
        retryCount: 0,
      };
    }

    // Strip workspaceId from the params payload — it travels in the
    // envelope frame, not the inner method params. Otherwise the
    // runner-side handler sees an unexpected field.
    const { workspaceId: _ws, ...callParams } = parameters;

    let heldLease: { workspaceId: string; holder: string } | null = null;
    // Which hosted machine ran the call, for the run's step (agents/step-machine.ts).
    let machine: StepMachine | null = null;
    try {
      // The agent's "Runs on": a pinned runner takes the call whichever
      // runner published the tool, and nothing reroutes it (labels become
      // a check on that runner).
      const pinned = !!options.pinnedRunnerId;
      let targetRunnerId = options.pinnedRunnerId ?? cfg.runnerId ?? '';
      // A hosted environment: the environment's own tool, or a runner tool
      // of an agent whose machine is an environment (agentConfig.environmentId).
      // The call goes to the caller's persistent workspace there; a parked
      // one is woken and the caller is told to try again shortly.
      const environmentId = cfg.environmentId ?? options.environmentId ?? null;
      if (environmentId) {
        if (!this.hostedDispatch) {
          return this.runnerFailure('runner_not_found', 'Hosted environments are not available on this server', startTime);
        }
        let target: Awaited<ReturnType<HostedDispatch['resolveTarget']>>;
        try {
          target = await this.hostedDispatch.resolveTarget(environmentId, {
            organizationId: options.organizationId,
            principal: options.principal,
            callerUserId: options.userId ?? null,
            agentId: options.agentId ?? scope?.agentId ?? null,
            // The job this call belongs to holds the person's workspace
            // while it works there; another job's calls wait their turn.
            runId,
            // A workspace the call names: one of the caller's inherited,
            // read-only workspaces there (anything else is ignored).
            workspaceId: workspaceId ?? null,
            signal: options.signal,
          });
        } catch (err: any) {
          const failure = this.runnerFailure(err?.code ?? 'workspace_unavailable', err?.message ?? String(err), startTime);
          // The machine itself could not start: the run fails on it rather
          // than letting the model answer as if the call ran.
          if (err?.machine?.failed) {
            // The sentence and masked detail every caller shows: a run, the UI, MCP.
            failure.metadata = {
              ...failure.metadata,
              [MACHINE_FAILED]: true,
              machineError: err.machine.error ?? null,
              machineProblem: machineProblem(err.machine.error ?? null),
            };
          }
          return failure;
        }
        if (target.kind === 'waking' || target.kind === 'busy') {
          const code = target.kind === 'waking' ? WORKSPACE_WAKING : WORKSPACE_BUSY;
          return {
            ...this.runnerFailure(code, target.message, startTime),
            metadata: { runnerErrorCode: code, retryAfterMs: target.retryAfterMs, retryable: true },
          };
        }
        if (target.lease?.releaseAfterCall) heldLease = { workspaceId: target.workspaceId, holder: target.lease.holder };
        targetRunnerId = target.runnerId;
        workspaceId = target.workspaceId;
        machine = { environmentId, environment: environmentNameOf(tool.name), hostedRunnerId: target.hostedRunnerId, workspaceId: target.workspaceId };
      } else if (cfg.requiresWorkspace && !workspaceId && runId && this.runWorkspaces) {
        const workspace = await this.runWorkspaces.acquire({
          runnerId: targetRunnerId,
          pinned,
          organizationId: options.organizationId,
          runId,
          agentId: options.agentId ?? scope?.agentId ?? null,
          callerUserId: options.userId ?? null,
          principal: options.principal,
          labels: options.runnerLabels,
          signal: options.signal,
        });
        workspaceId = workspace.id;
        // The work goes where its workspace is, which labels may have
        // chosen over the tool's own runner.
        targetRunnerId = workspace.runnerId ?? targetRunnerId;
      }
      const response = await this.runnerCalls.dispatch(
        targetRunnerId,
        cfg.method,
        callParams,
        workspaceId,
        // The caller rides along so the runner's own visibility is checked
        // at dispatch too, not only the tool row's -- as the run's principal,
        // so a gateway run is judged by its gateway's scope.
        {
          signal: options.signal,
          timeoutMs: runnerCallWait(tool.configuration?.timeout, callParams),
          callerUserId: options.userId ?? null,
          principal: options.principal,
          // The agent's machine requirements (gpu=yes): the call goes to an
          // online runner with those labels, this tool's own when it has them.
          labels: environmentId ? undefined : options.runnerLabels,
          pinned,
          organizationId: options.organizationId,
        },
      );
      // A hosted workspace's idle clock restarts with every call.
      if (environmentId) await this.hostedDispatch?.touchRunner(targetRunnerId).catch(() => undefined);
      if (!response.ok) {
        return {
          success: false,
          error: response.error?.message ?? `runner method ${cfg.method} reported failure`,
          data: response.error,
          executionTime: Date.now() - startTime,
          cached: false,
          rateLimited: false,
          retryCount: 0,
          ...(machine ? { metadata: { machine } } : {}),
        };
      }
      return {
        success: true,
        data: response.result,
        executionTime: Date.now() - startTime,
        cached: false,
        rateLimited: false,
        retryCount: 0,
        ...(machine ? { metadata: { machine } } : {}),
      };
    } catch (err: any) {
      if (err instanceof RunnerCallError) {
        return {
          success: false,
          error: `${err.code}: ${err.message}`,
          executionTime: Date.now() - startTime,
          cached: false,
          rateLimited: false,
          retryCount: 0,
          metadata: { runnerErrorCode: err.code, cause: err.cause, ...(machine ? { machine } : {}) },
        };
      }
      throw err;
    } finally {
      // A lone call gives the workspace back; a job keeps it until it ends.
      if (heldLease) await this.hostedDispatch?.releaseLease(heldLease.workspaceId, heldLease.holder).catch(() => undefined);
    }
  }

  /** A runner-backed call that could not be dispatched, in the shape every caller reads. */
  private runnerFailure(code: string, message: string, startTime: number): ToolExecutionResult {
    return {
      success: false,
      error: `${code}: ${message}`,
      executionTime: Date.now() - startTime,
      cached: false,
      rateLimited: false,
      retryCount: 0,
      metadata: { runnerErrorCode: code },
    };
  }

  /**
   * Dispatch a memory-backed tool. Maps the tool's memoryConfig
   * (method + scope) onto a CanonicalMemoryService call. The tool's
   * input parameters carry the per-call args (content/query/tags/...);
   * scope comes from the Tool row, not the caller.
   */
  private async executeMemoryCall(
    tool: Tool,
    parameters: Record<string, any>,
    options: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const cfg = tool.memoryConfig!;
    try {
      const actor = { user_id: options.userId };
      let data: any;
      switch (cfg.method) {
        case 'store': {
          if (typeof parameters.content !== 'string' || !parameters.content.trim()) {
            throw new BadRequestException("memory.store requires non-empty 'content'");
          }
          data = await this.memoryService.put({
            mode: cfg.mode ?? 'memory',
            scope: cfg.scope,
            content: parameters.content,
            tier: parameters.tier,
            tags: parameters.tags,
            confidence: parameters.confidence,
            ttl_seconds: parameters.ttl_seconds,
          } as any, actor);
          break;
        }
        case 'recall': {
          if (typeof parameters.query !== 'string' || !parameters.query.trim()) {
            throw new BadRequestException("memory.recall requires non-empty 'query'");
          }
          data = await this.memoryService.search({
            scope: cfg.scope,
            query: parameters.query,
            top_k: parameters.top_k,
            tags: parameters.tags,
            tier: parameters.tier,
          } as any);
          break;
        }
        case 'list': {
          data = await this.memoryService.list({
            scope: cfg.scope,
            tier: parameters.tier,
            tags: parameters.tags,
            limit: parameters.limit,
            cursor: parameters.cursor ?? null,
          } as any);
          break;
        }
        case 'search': {
          if (typeof parameters.query !== 'string' || !parameters.query.trim()) {
            throw new BadRequestException("memory.search requires non-empty 'query'");
          }
          data = await this.memoryService.search({
            scope: cfg.scope,
            query: parameters.query,
            top_k: parameters.top_k,
            fts_only: true,
          } as any);
          break;
        }
        default:
          throw new BadRequestException(`unknown memory method: ${cfg.method}`);
      }
      return {
        success: true,
        data,
        executionTime: Date.now() - startTime,
        cached: false,
        rateLimited: false,
        retryCount: 0,
      };
    } catch (err: any) {
      return {
        success: false,
        error: err?.message ?? String(err),
        executionTime: Date.now() - startTime,
        cached: false,
        rateLimited: false,
        retryCount: 0,
      };
    }
  }

  /**
   * Dispatch an MCP-backed tool (materialized from an external MCP
   * source). Bridges to McpSourcesService which runs tools/call over
   * streamable HTTP. Remote/transport failures come back as typed
   * McpClientError codes and are mapped onto a failed
   * ToolExecutionResult — a flaky remote server must never surface as
   * a raw 500 to the caller.
   */
  private async executeMcpCall(
    tool: Tool,
    parameters: Record<string, any>,
    options: ToolExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const startTime = Date.now();
    const cfg = tool.configuration!.mcp!;
    try {
      const mapped = await this.mcpSources.executeToolCall(
        tool.organizationId,
        cfg,
        parameters,
        // The source's connection is resolved as the run's principal.
        {
          timeoutMs: tool.configuration?.timeout,
          signal: options.signal,
          principal: options.principal ?? userPrincipal(options.userId),
          // A 2026 server may stop to ask a person something. Only a caller
          // that can ask one and call again (the autonomous runtime, which
          // pauses on ask_user and holds approvals itself) gets its question;
          // everyone else gets a tool error that says what it wanted.
          runId: options.runId ?? null,
          canAskPerson: options.holdForApproval === 'caller' && !!options.runId,
        },
      );
      return {
        success: mapped.success,
        data: mapped.data,
        error: mapped.error,
        executionTime: Date.now() - startTime,
        cached: false,
        rateLimited: false,
        retryCount: 0,
        metadata: { mcpSourceId: cfg.sourceId, remoteName: cfg.remoteName },
      };
    } catch (err: any) {
      if (err instanceof McpClientError) {
        return {
          success: false,
          error: `${err.code}: ${err.message}`,
          executionTime: Date.now() - startTime,
          cached: false,
          rateLimited: false,
          retryCount: 0,
          metadata: { mcpErrorCode: err.code, mcpSourceId: cfg.sourceId, remoteName: cfg.remoteName },
        };
      }
      throw err;
    }
  }

  private abortedResult(startTime: number): ToolExecutionResult {
    return {
      success: false,
      error: 'Tool execution cancelled',
      executionTime: Date.now() - startTime,
      cached: false,
      rateLimited: false,
      retryCount: 0,
      metadata: { cancelled: true },
    };
  }
}

/** The environment a hosted environment's own tool belongs to: `env.<name>.<method>`; null for any other tool. */
export function environmentNameOf(toolName: string | null | undefined): string | null {
  const m = /^env\.([a-z][a-z0-9-]*)\./.exec(toolName ?? '');
  return m ? m[1] : null;
}