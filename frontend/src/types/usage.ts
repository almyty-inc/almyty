import type { Gateway, Tool, LlmProvider, User, Organization, ApiAuthType } from './index';
import type { RouteAttribution, RoutingPolicy } from './models';
import type { AgentMemoryConfig, AgentModels } from './agent-models';
import type { AgentSchedule } from '@/lib/schedule';
import type { AlwaysOnConfig } from '@/lib/always-on';
// Usage Metrics Types
export interface UsageMetric {
  id: string
  type: MetricType
  value: number
  status: MetricStatus
  gatewayId?: string
  toolId?: string
  userId?: string
  organizationId?: string
  llmProviderId?: string
  dimensions?: Record<string, any>
  metadata?: {
    requestId?: string
    userAgent?: string
    ipAddress?: string
    endpoint?: string
    method?: string
    statusCode?: number
    errorMessage?: string
    responseSize?: number
    requestSize?: number
  }
  timestamp: string
  createdAt: string
  gateway?: Gateway
  tool?: Tool
  user?: User
  organization?: Organization
  llmProvider?: LlmProvider
}

/** Mirrors backend MetricType. Members exist only where an emitter does. */
export enum MetricType {
  REQUEST_COUNT = 'request_count',
  RESPONSE_TIME = 'response_time',
  SECURITY_THREAT_BLOCKED = 'security_threat_blocked',
  PII_FILTERED = 'pii_filtered',
  MCP_SESSION = 'mcp_session',
  MCP_TOOL_CALL = 'mcp_tool_call',
  UTCP_MANUAL = 'utcp_manual',
  UTCP_DIRECT_CALL = 'utcp_direct_call',
  A2A_MESSAGE = 'a2a_message',
  A2A_WORKFLOW = 'a2a_workflow',
  RUN_PROJECTION_MISMATCH = 'run_projection_mismatch',
}

export enum MetricStatus {
  SUCCESS = 'success',
  ERROR = 'error',
  TIMEOUT = 'timeout',
  RATE_LIMITED = 'rate_limited',
  UNAUTHORIZED = 'unauthorized',
}

export interface PaginatedUsers {
  users: User[]
  total: number
  page: number
  limit: number
  totalPages: number
}

export interface Dashboard {
  totalRequests: number
  totalUsers: number
  totalOrganizations: number
  totalGateways: number
  totalTools: number
  recentActivity: Activity[]
  metrics: {
    requests: { current: number; change: number }
    responseTime: { current: number; change: number }
    errorRate: { current: number; change: number }
    costs: { current: number; change: number }
  }
}

export interface Activity {
  id: string
  type: string
  description: string
  userId?: string
  organizationId?: string
  metadata?: Record<string, any>
  timestamp: string
}

// Additional entity types referenced in relationships
export interface GatewayTool {
  id: string
  gatewayId: string
  toolId: string
  isActive: boolean
  configuration?: Record<string, any>
  createdAt: string
  gateway: Gateway
  tool: Tool
}

export interface GatewayAuth {
  id: string
  gatewayId: string
  type: ApiAuthType
  configuration: Record<string, any>
  isActive: boolean
  createdAt: string
  gateway: Gateway
}

export interface LlmSession {
  id: string
  gatewayId?: string
  llmProviderId: string
  organizationId: string
  userId?: string
  configuration: Record<string, any>
  totalTokens: number
  inputTokens: number
  outputTokens: number
  totalCost: number
  costs?: Record<string, number>
  toolCalls: number
  messageCount: number
  status: string
  metadata?: Record<string, any>
  startedAt: string
  endedAt?: string
  createdAt: string
  gateway?: Gateway
  llmProvider: LlmProvider
  organization: Organization
  user?: User
  messages: LlmMessage[]
}

export interface LlmMessage {
  id: string
  sessionId: string
  role: string
  content: any
  toolCalls?: any[]
  toolResults?: any[]
  tokenCount: number
  cost: number
  metadata?: Record<string, any>
  timestamp: string
  createdAt: string
  session: LlmSession
}

// Agent Orchestration
export enum AgentStatus {
  DRAFT = 'draft',
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  ERROR = 'error',
}

export interface AgentPipeline {
  nodes: PipelineNode[]
  edges: PipelineEdge[]
  viewport?: { x: number; y: number; zoom: number }
}

export interface PipelineNode {
  id: string
  type: 'input' | 'output' | 'llm_call' | 'tool_call' | 'condition' | 'loop' | 'transform' | 'merge' | 'parallel' | 'sub_agent' | 'verify' | 'extract_context' | 'decision' | 'code'|'extract_context' | 'decision' | 'code'
  position: { x: number; y: number }
  data: Record<string, any>
}

export interface PipelineEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string
  targetHandle?: string
  label?: string
}

export interface AgentModelIssue {
  code: 'MODEL_NOT_FOUND'
  model: string
  providerId?: string
  message: string
  detectedAt: string
}

/**
 * Why the backend switched a schedule or Always on off on its own, for
 * every reason other than a retired model (that one is AgentModelIssue).
 * The codes are those of AgentPauseReason in
 * backend/src/entities/agent.entity.ts.
 */
export interface AgentPauseReason {
  code: 'OWNER_CANNOT_RUN' | 'OWNER_NOT_MEMBER' | 'RESTORE_FAILED' | 'WAKE_LOOP' | 'CAPACITY_EXHAUSTED' | 'IDENTITY_LAPSED'
  message: string
  detectedAt: string
}

/** What happens to a call a script makes (code mode): run it, ask a person first, or refuse it. */
export type CodeWriteAction = 'allow' | 'stage' | 'deny'

export interface CodeModeConfig {
  writes?: { write?: CodeWriteAction; destructive?: CodeWriteAction; tools?: Record<string, CodeWriteAction> }
  grants?: Array<{ toolId: string; max: number }>
  extractor?: { providerId: string; model?: string } | null
}

/** One staged call of a script's change set (backend entities/code-execution.entity.ts). */
export interface ChangeSetEntry {
  id: number
  toolId: string
  toolName: string
  codeName: string
  title: string
  arguments: Record<string, unknown>
  sideEffect: 'read' | 'write' | 'destructive'
  reason: 'policy' | 'amount_rule'
  rule?: string
  outcome?: 'ran' | 'failed' | 'not_run'
  error?: string
}
/** An agent's numbers from the runs it still has: finished runs only. */
export interface AgentRunStats {
  /** Finished runs that still exist. */
  runs: number
  /** Of those, the runs that completed ("Completed"), whatever their answer's check said. */
  completed: number
  /** Completed runs whose final answer a checker gave a verdict on. */
  checked: number
  /** Of those, the runs whose check passed ("No contradictions found": no mismatch with the tool results, not proof the answer is right). */
  checksPassed: number
  /** Mean run time, ms. */
  averageRunTimeMs: number
  /** Dollars. */
  totalCost: number
  /** What the runs cost in other currencies, per currency. Never added to totalCost. */
  costs?: Record<string, number>
  /** Runs still going (running, waiting, queued): not in `runs`; absent when none. */
  active?: number
}

export interface Agent {

  id: string
  name: string
  description?: string
  organizationId: string
  status: AgentStatus
  version: string
  mode: 'workflow' | 'autonomous'
  pipeline: AgentPipeline
  instructions?: string
  personality?: string
  /** Always on (lib/always-on.ts has the full shape); edited on /agents/:id/always-on. */
  alwaysOn?: AlwaysOnConfig | null
  toolIds?: string[]
  /** 'private' = only its owner (createdBy) can see or use it. */
  visibility?: 'private' | 'team' | 'org'
  teamId?: string | null
  /**
   * Whether the signed-in person may manage this agent, as the server
   * decides it (org admin or owner, the agent's owner, or a lead of its
   * team). Only GET /agents/:id carries it.
   */
  viewerCanManage?: boolean
  modelConfig?: {
    providerId?: string
    model?: string
    routing?: RoutingPolicy
    temperature?: number
    maxTokens?: number
  }
  /** The Memory section; see backend/src/modules/agents/agent-memory-settings.ts. */
  memoryConfig?: AgentMemoryConfig
  agentConfig?: {
    /** Kept equal to "callableAgentIds is not empty" by the server. */
    canCallAgents?: boolean
    /** The other agents it may call or hand work to. */
    callableAgentIds?: string[]
    /** APIs it may use: every active tool of each, including tools added later. */
    apiIds?: string[]
    canCreateAgents?: boolean
    /** Temporary agents it may create in one run. */
    maxTemporaryAgents?: number
    /** Temporary agents of its runs that may exist at once. */
    maxTemporaryAgentsAlive?: number
    /**
     * How the model sees its tools (backend agents/agent-tool-mode.ts):
     * every definition, or search_tools/get_tool/call_tool plus the pinned
     * tools; `auto` switches above the threshold. Absent: the server default.
     */
    toolMode?: 'direct' | 'discover' | 'code' | 'auto'
    /** The `auto` threshold in tokens; absent: 3% of the model's context window. */
    toolModeThresholdTokens?: number
    /** Tools always shown in full, also when the model searches for the rest. */
    pinnedToolIds?: string[]
    /**
     * Scripts in the code tool mode (backend code-mode/code-write-policy.ts):
     * what happens to a change or a deletion a script makes (run, ask a
     * person first, or refuse), per-tool exceptions, per-run allowances and
     * the model extract() uses.
     */
    codeMode?: CodeModeConfig
    /** Machine label requirements for runner-backed tools; the server stores an object, a save may send text. */
    runnerLabels?: Record<string, string> | string
    /** Pin runner-backed work to one machine. */
    runnerId?: string | null
    /** Run runner-backed work on a hosted environment instead; never together with runnerId or runnerLabels. */
    environmentId?: string | null
    /**
     * Who unattended runs act as: its owner (default), or the agent itself
     * with its own connection grants and audit identity. 'agent' needs the
     * agent_identity entitlement.
     */
    runAs?: 'owner' | 'agent'
    verify?: {
      enabled?: boolean
      checkers?: Array<{ name?: string; providerId?: string; model?: string; instructions?: string }>
      policy?: 'all_pass' | 'majority' | 'any_fail_blocks'
      spec?: string
      /** Whether a failed final-answer check sends the answer back for fixes. Off by default: the check only reports. */
      revise?: boolean
      maxReviseLoops?: number
      /** Whether an answer whose check did not pass goes out with the check's note above it. Off by default: the note is on the run only. */
      markAnswer?: boolean
      triggers?: Array<'on_final_output' | 'every_n_steps' | 'on_tool_result'>
      everyNSteps?: number
    }
    constraints?: {
      enabled?: boolean
      autoLearn?: boolean
    }
  }
  isTemporary?: boolean
  /**
   * Autonomous agents: the roles that work on a request and how they work
   * together. The main role is mirrored into `modelConfig` by the server.
   */
  models?: AgentModels | null
  variables?: Record<string, any>
  settings?: {
    maxExecutionTime?: number
    maxNestingDepth?: number
    maxParallelNodes?: number
    budgetLimit?: number
    enableStreaming?: boolean
    /** lib/schedule.ts has the timing kinds and where a result goes. */
    schedule?: AgentSchedule & {
      /** Set by the backend when it paused the schedule on its own. */
      pausedReason?: AgentModelIssue | AgentPauseReason
    }
    /** Set by the backend when the vendor reported the agent's model no longer exists. */
    modelIssue?: AgentModelIssue
  }
  metadata?: Record<string, any>
  webhookUrl?: string
  /**
   * The agent's numbers, worked out on the server from the runs it still
   * has (backend agent-run-stats.ts). What every screen shows; a deleted
   * or swept run drops out of them.
   */
  runStats?: AgentRunStats
  /** The same numbers as `runStats`, under the API's older field names. Read `runStats`. */
  totalExecutions: number
  successfulExecutions: number
  checkedExecutions?: number
  passedCheckExecutions?: number
  totalCost: number
  averageExecutionTime: number
  lastExecutedAt?: string
  createdBy?: string
  createdAt: string
  updatedAt: string
}

export interface AgentExecution {
  id: string
  agentId: string
  organizationId: string
  userId?: string
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'waiting_approval'
  input?: Record<string, any>
  output?: any
  nodeResults?: Record<string, {
    nodeId: string
    nodeType: string
    status: string
    executionTime?: number
    input?: any
    output?: any
    error?: string
    cost?: number
    costs?: Record<string, number>
    tokens?: { input: number; output: number }
    /** Present when the node carried a routing policy: which card answered and why. */
    routing?: RouteAttribution
    /** The model a model step answered with, routed or pinned. */
    model?: string
  }>
  executionTime: number
  totalCost: number
  /** Spend in other currencies than USD, per currency; never added to totalCost (USD). */
  costs?: Record<string, number>
  totalTokens: number
  error?: string
  metadata?: Record<string, any>
  createdAt: string
  updatedAt: string
}

// Credential type returned from the API
export interface ApiCredential {
  id: string
  name: string
  type: string
  isExpired?: boolean
  lastUsedAt?: string
}

export enum CredentialType {
  API_KEY = 'api_key',
  BEARER_TOKEN = 'bearer_token',
  BASIC_AUTH = 'basic_auth',
  OAUTH2 = 'oauth2',
  JWT = 'jwt',
  CUSTOM = 'custom',
  AWS_SIGV4 = 'aws_sigv4',
  GOOGLE_SERVICE_ACCOUNT = 'google_service_account',
  MTLS = 'mtls',
}

export interface OAuth2Preset {
  name: string
  authorizationUrl: string
  tokenUrl: string
  defaultScopes: string[]
  requiresPKCE: boolean
}

// Request log entry returned from analytics API
export interface RequestLog {
  id: string
  method: string
  path: string
  statusCode: number
  responseTime: number
  protocol?: string
  // MCP requests only: the JSON-RPC method, and the tool a tools/call named.
  mcpMethod?: string | null
  mcpTool?: string | null
  // Who called: the MCP client's name and version, else the User-Agent.
  client?: string | null
  ipAddress?: string
  timestamp: string
}

// Tool usage analytics entry
export interface ToolUsageEntry {
  toolId: string
  // Joined by the backend; null once the tool has been deleted.
  toolName?: string | null
  totalExecutions: number
  successRate: number
  avgExecutionTime: number
  lastUsed: string | null
}

// Gateway usage analytics entry
export interface GatewayUsageEntry {
  gatewayId: string
  totalRequests: number
  successCount: number
  errorCount: number
  successRate: number
}

// LLM usage analytics entry
export interface LlmUsageEntry {
  providerId: string
  sessionCount: number
  totalMessages: number
  totalInputTokens: number
  totalOutputTokens: number
  totalToolCalls: number
  totalCostCents: number
  /** Spend in other currencies than USD, cents of each; never added to totalCostCents. */
  otherCurrencyCents?: Record<string, number>
}

// Timeline data point
export interface TimelineEntry {
  timestamp?: string
  date?: string
  requests?: number
  count?: number
}

// Gateway tool association (for tool-detail page)
export interface GatewayToolAssociation {
  id: string
  gateway?: {
    id: string
    name: string
    endpoint?: string
    type?: string
  }
}

// Agent version snapshot
export interface AgentVersionSnapshot {
  version: string
  pipeline: AgentPipeline
  savedAt: string
  changelog: string
}

export interface VaultCredential {
  id: string
  name: string
  type: string
  description?: string
  isActive: boolean
  lastUsedAt?: string
  expiresAt?: string
  createdAt: string
  usedBy?: { type: string; id: string; name?: string }[]
  organizationId: string
}

export interface AccessKey {
  id: string
  keyPrefix: string
  name: string
  scopes: string[]
  gatewayId?: string
  agentId?: string
  gateway?: { id: string; name: string; type: string }
  agent?: { id: string; name: string }
  isActive: boolean
  lastUsedAt?: string
  expiresAt?: string
  createdAt: string
}

// Agent audit log entry
export interface AgentAuditEntry {
  action: string
  userId: string
  timestamp: string
  details?: Record<string, unknown>
}

