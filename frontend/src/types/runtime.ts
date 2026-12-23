import type { RunStepRole } from './agent-models'
// ── Agent Runtime (Autonomous Mode) ──

export type AgentRunMode = 'workflow' | 'autonomous'

export type AgentRunStatus = 'pending' | 'running' | 'waiting_input' | 'waiting_approval' | 'waiting_client_tool' | 'sleeping' | 'completed' | 'failed' | 'cancelled' | 'timeout'

export interface AgentRunStep {
  type: string
  input?: any
  output?: any
  cost?: number
  /** The step's spend per currency; `cost` is its USD entry. */
  costs?: Record<string, number>
  tokens?: { input: number; output: number }
  duration?: number
  timestamp: string
  error?: string
  /** Autonomous runs: which role of the agent's models made this call. Older runs lack it. */
  role?: RunStepRole
  /** A tool call on a hosted environment: the machine that ran it. */
  machine?: StepMachine
}

/** Which hosted machine ran a step's tool call, and how long it took to start when it had to. */
export interface StepMachine {
  environmentId: string
  /** The environment's name when the tool is one of its own; null otherwise. */
  environment: string | null
  hostedRunnerId: string
  workspaceId: string
  coldStartMs?: number
}

export interface AgentRun {
  id: string
  agentId: string
  organizationId: string
  userId?: string
  mode: AgentRunMode
  status: AgentRunStatus
  thread: Array<{ role: string; content: any; toolCalls?: any[]; toolCallId?: string; timestamp?: string }>
  workingMemory: Record<string, any>
  steps: AgentRunStep[]
  currentStep: number
  maxSteps: number
  input?: Record<string, any>
  output?: any
  error?: string
  /** USD only. */
  totalCost: number
  /** Spend per currency, USD included (totalCost is its USD entry). Never added across currencies. */
  costs?: Record<string, number>
  totalTokens: number
  executionTime: number
  metadata?: Record<string, any>
  /** Durable runs: the seq of the run's last logged event, where a live view of it resumes. */
  headSeq?: number
  limits?: {
    maxSteps?: number
    maxDurationMs?: number
    maxCostCents?: number
    maxTokens?: number
    maxToolCalls?: number
  }
  parentRunId?: string
  /** The channel the run came in on; null for the dashboard and the API. */
  channelId?: string | null
  /** Where the run came from (`metadata.source`: a2a, mcp, a channel's adapter ...), on list rows. */
  source?: string | null
  createdAt: string
  updatedAt: string
}

export interface PromotedSkill {
  id: string
  organizationId: string
  agentId?: string
  sourceRunId?: string
  name: string
  slug: string
  description?: string
  content: string
  frontmatter?: Record<string, any>
  inputExample?: any
  version: number
  createdBy?: string
  createdAt: string
  updatedAt: string
}

export interface AgentConstraint {
  id: string
  organizationId: string
  agentId: string
  rule: string
  sourceRunId?: string
  active: boolean
  origin: 'learned' | 'manual'
  createdBy?: string
  createdAt: string
  updatedAt: string
}

// ── Memory System ──

export type MemoryType = 'fact' | 'preference' | 'context' | 'episode' | 'instruction'
export type MemoryScope = 'agent' | 'shared' | 'global'

export interface Memory {
  id: string
  organizationId: string
  type: MemoryType
  content: string
  embedding?: number[]
  source?: { type: string; id?: string; name?: string }
  scope: MemoryScope
  agentIds: string[]
  tags: string[]
  metadata?: Record<string, any>
  isActive: boolean
  accessCount: number
  lastAccessedAt?: string
  createdBy?: string
  createdAt: string
  updatedAt: string
  similarity?: number
}

// ── File Store ──

export interface AgentFile {
  id: string
  organizationId: string
  agentId?: string
  runId?: string
  name: string
  mimeType: string
  size: number
  storageKey: string
  storageUrl?: string
  extractedText?: string
  memoryId?: string
  uploadedBy?: string
  metadata?: Record<string, any>
  createdAt: string
  downloadUrl?: string
}

// ── Comprehensive Audit Log ──

export type AuditAction =
  | 'create' | 'update' | 'delete'
  | 'activate' | 'deactivate' | 'execute' | 'invoke'
  | 'schedule' | 'unschedule' | 'duplicate' | 'import' | 'export' | 'rollback'
  | 'run_start' | 'run_complete' | 'run_fail' | 'run_cancel' | 'run_input'
  | 'tool_execute' | 'tool_activate' | 'tool_deactivate'
  | 'gateway_activate' | 'gateway_deactivate' | 'tool_assign' | 'tool_remove'
  | 'memory_store' | 'memory_recall' | 'memory_update' | 'memory_delete'
  | 'file_upload' | 'file_download' | 'file_delete'
  | 'interface_deploy' | 'interface_message'
  | 'login' | 'api_key_create' | 'api_key_revoke' | 'sessions_revoke'
  | 'credential_create' | 'credential_update' | 'credential_delete' | 'credential_use'
  | 'ownership_transfer' | 'visibility_change'
  | 'visitor_data_export' | 'visitor_data_erase'
  | 'approval_gate' | 'approval_decided' | 'sso_login'
  | 'invite_send' | 'invite_accept' | 'invite_revoke' | 'member_role_change' | 'member_remove'
  | 'team_create' | 'team_update' | 'team_delete'
  | 'team_member_add' | 'team_member_role_change' | 'team_member_remove'

export type AuditResource =
  | 'agent' | 'agent_run' | 'tool' | 'gateway' | 'api'
  | 'memory' | 'file' | 'interface' | 'credential'
  | 'api_key' | 'user' | 'organization' | 'llm_provider' | 'llm_session'
  | 'runner' | 'approval' | 'team' | 'invitation'

export interface AuditLogEntry {
  id: string
  organizationId: string
  userId?: string
  userEmail?: string
  action: AuditAction
  resourceType: AuditResource
  resourceId: string
  resourceName?: string
  details?: Record<string, any>
  changes?: { field: string; from: any; to: any }[]
  ipAddress?: string
  userAgent?: string
  status?: string
  duration?: number
  cost?: number
  metadata?: Record<string, any>
  createdAt: string
}

// ── SDK Map Types ──

export interface SdkMap {
  packageName: string
  version: string
  exports: SdkExport[]
}

export interface SdkExport {
  name: string
  kind: 'class' | 'function' | 'const' | 'namespace'
  description?: string
  constructorParams?: SdkParam[]
  methods?: SdkMethod[]
  properties?: SdkProperty[]
  params?: SdkParam[]
}

export interface SdkMethod {
  name: string
  description?: string
  params: SdkParam[]
  returnType?: SdkType
  isAsync: boolean
}

export interface SdkProperty {
  name: string
  description?: string
  type: SdkType
  methods?: SdkMethod[]
  properties?: SdkProperty[]
}

export interface SdkParam {
  name: string
  type: SdkType
  required: boolean
  description?: string
}

export interface SdkType {
  kind: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'union' | 'enum' | 'class_ref' | 'function' | 'any' | 'void' | 'buffer'
  properties?: SdkParam[]
  itemType?: SdkType
  enumValues?: string[]
  className?: string
  rawType?: string
}

// ── External Agents (imported A2A) ──

export type ExternalAgentStatus = 'active' | 'error' | 'card_stale'

export interface ExternalAgent {
  id: string
  organizationId: string
  name: string
  description?: string
  agentCardUrl: string
  cachedCard?: any
  cardLastFetchedAt?: string
  baseRpcUrl?: string
  credentialId?: string
  status: ExternalAgentStatus
  totalRequests: number
  successfulRequests: number
  createdAt: string
  updatedAt: string
}