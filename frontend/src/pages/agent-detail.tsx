import React, { useState, useMemo, useEffect } from 'react'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { type Node, type Edge } from '@xyflow/react'

import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { NotFoundState, QueryError } from '@/components/ui/query-error'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { ExecutionTab } from '@/components/agents/execution-tab'

import { api, agentsApi, memoriesApi, filesApi, versionsApi, toolsApi } from '@/lib/api'
import { useNotifications } from '@/store/app'
import { useOrganizationStore } from '@/store/organization'
import type {
  Agent,
  AgentExecution,
  PipelineEdge,
  AgentVersionSnapshot,
  AgentAuditEntry,
  AgentRun,
  AgentFile,
} from '@/types'
import { canvasNodes, type StoredPipelineNode } from '@/lib/pipeline-canvas-nodes'
import { AgentHeader } from '@/components/agents/detail/agent-header'
import { AgentStats } from '@/components/agents/detail/agent-stats'
import { ModelIssueBanner } from '@/components/agents/detail/model-issue-banner'
import { ModelAvailabilityBanner } from '@/components/agents/detail/model-availability-banner'
import { PauseReasonBanner } from '@/components/agents/detail/pause-reason-banner'
import { RunFailureBanner } from '@/components/agents/detail/run-failure-banner'
import { ExecutionPlan } from '@/components/agents/detail/execution-plan'
import { ReadinessBanner, type ReadinessResult } from '@/components/agents/detail/readiness-banner'


import { PipelineCanvas } from '@/components/agents/detail/pipeline-canvas'
import { OverviewTab } from '@/components/agents/detail/overview-tab'
import { RunsTab } from '@/components/agents/detail/runs-tab'
import { MemoryTab, type AgentMemoryItem } from '@/components/agents/detail/memory-tab'
import { agentMemoryScope } from '@/components/agents/agent-memory-scope'
import { FilesTab } from '@/components/agents/detail/files-tab'
import { ChannelsTab } from '@/components/channels/channels-tab'
import { AgentApiAccessSection } from '@/components/agents/detail/agent-api-access-section'
import { PromotedSkillsTab } from '@/components/agents/detail/promoted-skills-tab'
import { ConstraintsTab } from '@/components/agents/detail/constraints-tab'
import { RunPanel } from '@/components/agents/detail/run-panel'
import { getApiErrorMessage, isNotFoundError } from '@/lib/api-error'
import { agentStatsPollInterval, runStatsBehind, runsListPollInterval } from '@/lib/agent-run'

export function AgentDetailPage() {
  useEffect(() => {
    document.title = 'Agent Details | almyty'
    return () => { document.title = 'almyty' }
  }, [])

  const { id, runId } = useParams<{ id: string; runId?: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { success, error: errorNotif } = useNotifications()
  const orgId = useOrganizationStore((s) => s.currentOrganization?.id)

  const [runPanelOpen, setRunPanelOpen] = useState(false)
  // `?tab=channels` opens a tab directly: the channel pages link back to it.
  // /agents/:id/runs/:runId (Last woke, What woke it lately, Approvals) opens the Runs tab with that run open.
  const [searchParams] = useSearchParams()
  const [activeTab, setActiveTab] = useState(() => searchParams.get('tab') || (runId ? 'runs' : 'overview'))
  // Last woke on the Overview tab links here from this same page, which stays
  // mounted (both routes render this page): switch to Runs when the link is followed.
  useEffect(() => {
    if (runId) setActiveTab('runs')
  }, [runId])

  // Webhook state (lifted so overview tab can use it, synced from agent data)
  const [webhookUrl, setWebhookUrl] = useState('')

  // Fetch agent
  const { data: agentData, isLoading, isError, error: agentError, refetch: refetchAgent } = useQuery({
    queryKey: ['agent', id],
    queryFn: () => agentsApi.getById(id!),
    enabled: !!id,
    // Asking again for an agent that is not there gets the same answer.
    retry: (count, err) => !isNotFoundError(err) && count < 1,
    // While a run is going (and for an always-on agent, whose wakes start runs by themselves) the header's numbers are read again.
    refetchInterval: (query) => agentStatsPollInterval(query.state.data as Agent | undefined),
  })

  const agent = agentData as Agent | undefined
  const workflow = !!agent && agent.mode !== 'autonomous'
  const readiness = useQuery({
    queryKey: ['agent-readiness', id, orgId],
    queryFn: async () => (await api.get(`/agents/${id}/readiness`)).data.data as ReadinessResult,
    enabled: workflow,
    retry: false,
  })
  // The org's tools (the builder's query), so the pipeline canvas marks a
  // tool step whose tool is inactive or deleted.
  const { data: rawTools } = useQuery({
    queryKey: ['tools', orgId, 'all'],
    queryFn: () => toolsApi.getAll(orgId),
    enabled: workflow && !!orgId,
  })
  const availableTools = Array.isArray(rawTools) ? rawTools : (rawTools as any)?.tools || []

  // Fetch executions: one page, and how many there are in all.
  const { data: executionsData, error: executionsError, refetch: refetchExecutions } = useQuery({
    queryKey: ['agent-executions', id],
    queryFn: () => agentsApi.getExecutionsPage(id!, { limit: 20 }),
    enabled: !!id,
  })

  const executions: AgentExecution[] = executionsData?.items ?? []

  // Fetch version history
  const { data: versionsData } = useQuery({
    queryKey: ['agent-versions', id],
    queryFn: async () => {
      const d = await agentsApi.getVersions(id!)
      return d || []
    },
    enabled: !!id,
  })

  const versions: AgentVersionSnapshot[] = Array.isArray(versionsData) ? versionsData : []

  // Fetch entity version history (typeorm-versions)
  const { data: entityVersionsData } = useQuery({
    queryKey: ['entity-versions', 'Agent', id],
    queryFn: async () => {
      // apiGet already unwraps the {success, data} envelope via extractData,
      // so `res` is the versions array itself — `res.data` would double-unwrap
      // to undefined and silently empty the Change History. Match the other
      // list callers in this file.
      const res = await versionsApi.getVersions('Agent', id!)
      return Array.isArray(res) ? res : (res?.data || [])
    },
    enabled: !!id,
  })

  const entityVersions: Array<{
    id: number
    itemType: string
    itemId: string
    event: string
    owner: string
    object: Record<string, any>
    timestamp: string
  }> = Array.isArray(entityVersionsData) ? entityVersionsData : []

  // Fetch audit log
  const { data: auditLogData } = useQuery({
    queryKey: ['agent-audit-log', id],
    queryFn: async () => {
      const d = await agentsApi.getAuditLog(id!)
      return d || []
    },
    enabled: !!id,
  })

  const auditLog: AgentAuditEntry[] = Array.isArray(auditLogData) ? auditLogData : []

  // Fetch runs (autonomous mode). An autonomous agent's runs are its
  // Recent runs on Overview too, so they are read there as well. The page
  // holds the latest runs; the total counts every run of the agent.
  const { data: runsData, error: runsError, refetch: refetchRuns, isLoading: runsLoading } = useQuery({
    queryKey: ['agent-runs', id],
    queryFn: () => agentsApi.listRunsPage(id!),
    enabled: !!id && (activeTab === 'runs' || (activeTab === 'overview' && agent?.mode === 'autonomous')),
    // A running run is listed while it runs, not only once it has finished.
    refetchInterval: (query) => runsListPollInterval(query.state.data?.items ?? [], activeTab === 'runs'),
  })
  const runs: AgentRun[] = runsData?.items ?? []
  const runsTotal = (runsData?.total ?? runs.length) + (executionsData?.total ?? executions.length)
  // A run the header does not count yet (a push wake or a timer started it, not this page): read the agent again.
  const statsBehind = runStatsBehind(agent, runs)
  useEffect(() => {
    if (statsBehind) void refetchAgent()
  }, [statsBehind, runsData, refetchAgent])

  // Fetch memories: the memory this agent's runs read and write, per its
  // Memory section (whose memory: its own, each person's, or shared).
  const memoryScope = orgId && id ? agentMemoryScope(agent?.memoryConfig, orgId, id) : null
  const { data: memoriesData, error: memoriesError, refetch: refetchMemories } = useQuery({
    queryKey: ['agent-memories', id, orgId, memoryScope?.scope_type],
    queryFn: async () => {
      if (!memoryScope) return []
      const d: any = await memoriesApi.list({
        scope: memoryScope,
        mode: 'memory',
        limit: 100,
      })
      return d?.data?.items ?? d?.items ?? []
    },
    enabled: !!id && !!orgId && activeTab === 'memory',
  })

  const memories: AgentMemoryItem[] = Array.isArray(memoriesData) ? memoriesData : []

  // Fetch files
  const { data: filesData, error: filesError, refetch: refetchFiles } = useQuery({
    queryKey: ['agent-files', id],
    queryFn: async () => {
      const d = await filesApi.getAll({ agentId: id! })
      return Array.isArray(d) ? d : d?.data || []
    },
    enabled: !!id && activeTab === 'files',
  })

  const files: AgentFile[] = Array.isArray(filesData) ? filesData : []

  // Sync webhook state from agent data (the schedule has its own page)
  React.useEffect(() => {
    if (agent) setWebhookUrl(agent.webhookUrl || '')
  }, [agent])

  // Build React Flow nodes/edges from pipeline (read-only). A node written
  // without a position or `data` (over the API or MCP) is laid out here.
  const flowNodes: Node[] = useMemo(() => {
    if (!agent?.pipeline?.nodes) return []
    return canvasNodes(agent.pipeline.nodes as StoredPipelineNode[], agent.pipeline.edges).map((n) => ({
      ...n,
      selectable: false,
      draggable: false,
    }))
  }, [agent])

  const flowEdges: Edge[] = useMemo(() => {
    if (!agent?.pipeline?.edges) return []
    return agent.pipeline.edges.map((e: PipelineEdge) => ({
      id: e.id,
      source: e.source,
      target: e.target,
      sourceHandle: e.sourceHandle,
      targetHandle: e.targetHandle,
      label: e.label,
    }))
  }, [agent])

  // Duplicate mutation
  const duplicateMutation = useMutation({
    mutationFn: async () => {
      return agentsApi.duplicate(id!)
    },
    // Land on the copy. Staying put left the page identical to before
    // the click, so a duplicate that had in fact been created read as a
    // button that did nothing.
    onSuccess: async (copy: any) => {
      success('Agent duplicated', `"${copy?.name ?? 'The copy'}" was created as a draft.`)
      await queryClient.invalidateQueries({ queryKey: ['agents'] })
      if (copy?.id) navigate(`/agents/${copy.id}`)
    },
    onError: (err: any) => {
      errorNotif('Duplicate Failed', getApiErrorMessage(err, 'Failed to duplicate'))
    },
  })

  const activateMutation = useMutation({
    mutationFn: () => agentsApi.activate(id!),
    onSuccess: async () => {
      success('Agent activated', 'This agent is now active.')
      await queryClient.invalidateQueries({ queryKey: ['agent', id] })
      await queryClient.invalidateQueries({ queryKey: ['agents'] })
      // Both of these are on this same page and were invalidated by
      // nothing anywhere: the new version row and the audit entry
      // for what you just did stayed invisible until a reload.
      await queryClient.invalidateQueries({ queryKey: ['entity-versions', 'Agent', id] })
      await queryClient.invalidateQueries({ queryKey: ['agent-audit-log', id] })
    },
    onError: (err: any) => {
      errorNotif(
        'Could not activate',
        getApiErrorMessage(err, 'Failed to activate this agent.'),
      )
    },
  })

  const deactivateMutation = useMutation({
    mutationFn: () => agentsApi.deactivate(id!),
    onSuccess: async () => {
      success('Agent deactivated', 'This agent is now inactive.')
      await queryClient.invalidateQueries({ queryKey: ['agent', id] })
      await queryClient.invalidateQueries({ queryKey: ['agents'] })
      // Both of these are on this same page and were invalidated by
      // nothing anywhere: the new version row and the audit entry
      // for what you just did stayed invisible until a reload.
      await queryClient.invalidateQueries({ queryKey: ['entity-versions', 'Agent', id] })
      await queryClient.invalidateQueries({ queryKey: ['agent-audit-log', id] })
    },
    onError: (err: any) => {
      errorNotif(
        'Could not deactivate',
        getApiErrorMessage(err, 'Failed to deactivate this agent.'),
      )
    },
  })

  // Export handler
  const handleExport = async () => {
    try {
      const exportData = await agentsApi.exportAgent(id!)
      const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${agent?.name?.replace(/[^a-z0-9]/gi, '_').toLowerCase() || 'agent'}.json`
      a.click()
      URL.revokeObjectURL(url)
      success('Exported', 'Agent JSON downloaded.')
    } catch (err: any) {
      errorNotif('Export Failed', err?.message || 'Failed to export agent')
    }
  }

  // Technical documentation export handler (EU AI Act Annex-IV-style Markdown)
  const handleExportTechDoc = async () => {
    try {
      const markdown = await agentsApi.exportTechnicalDocumentation(id!)
      const blob = new Blob([markdown], { type: 'text/markdown' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${agent?.name?.replace(/[^a-z0-9]/gi, '_').toLowerCase() || 'agent'}-technical-documentation.md`
      a.click()
      URL.revokeObjectURL(url)
      success('Exported', 'Technical documentation downloaded.')
    } catch (err: any) {
      errorNotif('Export Failed', err?.message || 'Failed to export technical documentation')
    }
  }

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-96">
        <LoadingSpinner size="lg" />
      </div>
    )
  }

  // An unknown id is not a failure "Try again" can fix: say it is not
  // there and offer the way back.
  if ((isError && isNotFoundError(agentError)) || (!isError && !agent)) {
    return <NotFoundState thing="agent" backTo="/agents" backLabel="Back to agents" />
  }

  if (isError || !agent) {
    return (
      <div className="flex items-center justify-center h-96">
        <QueryError
          error={agentError}
          onRetry={() => refetchAgent()}
          title="Couldn't load agent"
        />
      </div>
    )
  }

  return (
    <div className="space-y-6">
      <AgentHeader
        agent={agent}
        onExport={handleExport}
        onExportTechDoc={handleExportTechDoc}
        onDuplicate={() => duplicateMutation.mutate()}
        onInvoke={() => setRunPanelOpen(true)}
        onActivate={() => activateMutation.mutate()}
        onDeactivate={() => deactivateMutation.mutate()}
        activationDisabled={activateMutation.isPending || (workflow && (readiness.isFetching || readiness.isError || !readiness.data?.ready))}
      />

      {workflow && <ReadinessBanner result={readiness.data} pending={readiness.isPending} failed={readiness.isError} onRetry={() => readiness.refetch()} onConfigure={() => setActiveTab('execution')} />}

      <ModelIssueBanner agent={agent} />
      <ModelAvailabilityBanner agentId={agent.id} />
      <PauseReasonBanner agent={agent} />
      <RunFailureBanner agent={agent} executions={executions} />

      {/* Run panel: opened by the header's Run button, inline in the page. */}
      {runPanelOpen && <RunPanel agent={agent} onClose={() => setRunPanelOpen(false)} />}

      {/* A link to one run leads with that run: the agent's totals would push its answer below the fold. */}
      {!runId && <AgentStats agent={agent} />}


      {/* Pipeline Canvas (read-only) -- hidden for autonomous agents */}
      {agent.mode !== 'autonomous' && (
        <ExecutionPlan agentId={agent.id} onConfigure={() => setActiveTab('execution')}>
          <PipelineCanvas flowNodes={flowNodes} flowEdges={flowEdges} tools={rawTools ? availableTools : undefined} />
        </ExecutionPlan>
      )}

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList variant="underline" aria-label="Agent sections">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="runs">Runs</TabsTrigger>
          <TabsTrigger value="execution">Execution</TabsTrigger>
          <TabsTrigger value="memory">Memory</TabsTrigger>
          <TabsTrigger value="files">Files</TabsTrigger>
          <TabsTrigger value="channels">Channels</TabsTrigger>
          <TabsTrigger value="skills">Skills</TabsTrigger>
          <TabsTrigger value="constraints">Constraints</TabsTrigger>
        </TabsList>

        <TabsContent value="execution" className="space-y-6">
          <ExecutionTab
            agentId={agent.id}
            mode={agent.mode === 'autonomous' ? 'autonomous' : 'workflow'}
            models={agent.models}
            modelConfig={agent.modelConfig}
          />
        </TabsContent>

        <TabsContent value="overview" className="space-y-6">
          <OverviewTab
            agent={agent}
            executions={executions}
            executionsError={(executionsError ?? (agent.mode === 'autonomous' ? runsError : null)) as Error | null}
            onRetryExecutions={() => { refetchExecutions(); if (agent.mode === 'autonomous') refetchRuns() }}
            runs={agent.mode === 'autonomous' ? runs : []}
            versions={versions}
            entityVersions={entityVersions}
            auditLog={auditLog}
            webhookUrl={webhookUrl}
            setWebhookUrl={setWebhookUrl}
            onShowAllRuns={() => setActiveTab('runs')}
          />
          <AgentApiAccessSection agentId={id!} ownerUserId={agent?.createdBy} viewerCanManage={agent?.viewerCanManage} />
        </TabsContent>

        <TabsContent value="runs" className="space-y-4">
          <RunsTab
            runs={runs}
            executions={executions}
            agentId={agent.id}
            openRunId={runId}
            ownerUserId={agent.createdBy}
            viewerCanManage={agent.viewerCanManage}
            total={runsTotal}
            runsTotal={runsData?.total}
            loading={runsLoading}
            executionsTotal={executionsData?.total}
          />
        </TabsContent>

        <TabsContent value="memory" className="space-y-4">
          {/* The tabs render QueryError when handed a failure; without
              these props those branches were unreachable. */}
          <MemoryTab agentId={id!} scope={memoryScope ?? undefined} memories={memories} error={memoriesError} onRetry={() => refetchMemories()} />
        </TabsContent>

        <TabsContent value="files" className="space-y-4">
          <FilesTab agentId={id!} files={files} error={filesError} onRetry={() => refetchFiles()} />
        </TabsContent>

        <TabsContent value="channels" className="space-y-4">
          <ChannelsTab agentId={id!} agentName={agent?.name} agentOwnerId={agent?.createdBy} viewerCanManage={agent?.viewerCanManage} />
        </TabsContent>

        <TabsContent value="skills" className="space-y-4">
          <PromotedSkillsTab agentId={id!} />
        </TabsContent>

        <TabsContent value="constraints" className="space-y-4">
          <ConstraintsTab agentId={id!} />
        </TabsContent>
      </Tabs>
    </div>
  )
}
