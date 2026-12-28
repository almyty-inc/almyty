import React, { useState, useEffect, useMemo, useCallback } from 'react'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import '@xyflow/react/dist/style.css'


import { QueryError } from '@/components/ui/query-error'
import { LoadingSpinner } from '@/components/ui/loading-spinner'

import { useAgentPipeline } from '@/components/agents/builder/use-agent-pipeline'
import { BuilderToolbar } from '@/components/agents/builder/builder-toolbar'
import { NextStepsBar } from '@/components/agents/builder/next-steps-bar'
import { TestPanel } from '@/components/agents/builder/test-panel'
import { CanvasArea } from '@/components/agents/builder/canvas-area'
import { AutonomousConfig, type AutonomousConfigProps } from '@/components/agents/builder/autonomous-config'
import { TemplateDraftNotice } from '@/components/agents/builder/template-draft-notice'
import { RunLimitsSection, useOrgRunLimits } from '@/components/agents/builder/run-limits-section'
import { modelsFromAgent, modelsPayload, modelsProblems, newAgentModels, splitAgentTeammates } from '@/components/agents/builder/agent-models'
import { memoryProblems } from '@/components/agents/builder/memory-section'
import { capabilityProblems } from '@/components/agents/builder/capabilities-section'
import { workflowIssues, type BuilderIssue, type GraphNode, type GraphEdge } from '@/components/agents/builder/validate-graph'
import { VisibilityField, type VisibilityValue } from '@/components/ui/visibility-field'
import { Button } from '@/components/ui/button'
import { isPrivateReferenceRefusal, privateToolsAmong, referencedToolIds } from '@/components/agents/builder/private-tools'
import { asProviderList, useModelCards, useProviderList } from '@/components/model-picker'
import { starterDefault } from '@/lib/starter-model'

import { agentsApi, toolsApi } from '@/lib/api'
import { agentTemplatesQuery } from '@/lib/list-queries'
import { captureEvent } from '@/lib/analytics'
import { useOrganizationStore } from '@/store/organization'
import { useNotifications } from '@/store/app'
import type { Agent, AgentMemoryConfig, AgentModels, PipelineNode, PipelineEdge } from '@/types'
import { canvasNodes as storedCanvasNodes, type StoredPipelineNode } from '@/lib/pipeline-canvas-nodes'
import { getApiErrorMessage } from '@/lib/api-error'
import { inputSchemaOf } from '@/components/agents/step-values'
import { cn } from '@/lib/utils'

const DEFAULT_PIPELINE_NODES: PipelineNode[] = [
  { id: 'input_1', type: 'input', position: { x: 50, y: 200 }, data: { schema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } } },
  { id: 'llm_1', type: 'llm_call', position: { x: 350, y: 200 }, data: { userPromptTemplate: '{{input.message}}' } },
  { id: 'output_1', type: 'output', position: { x: 650, y: 200 }, data: { mapping: '{{nodes.llm_1.output}}' } },
]

const DEFAULT_PIPELINE_EDGES: PipelineEdge[] = [
  { id: 'e1', source: 'input_1', target: 'llm_1' },
  { id: 'e2', source: 'llm_1', target: 'output_1' },
]

/** The mode a new agent starts in: autonomous. The backend's default is the same (agents.service.ts defaultAgentMode). */
export const NEW_AGENT_MODE = 'autonomous' as const

/** An autonomous agent's page height: its own height below md (the page scrolls as one), the screen from md up. */
export const BUILDER_FORM_HEIGHT = 'min-h-[calc(100dvh-64px)] md:h-[calc(100vh-64px)]'

/** A template's mode: what it says, else a workflow when it lays out steps. */
export function templateMode(template: { mode?: 'workflow' | 'autonomous'; pipeline?: { nodes?: unknown[] } | null }): 'workflow' | 'autonomous' {
  if (template.mode) return template.mode
  return (template.pipeline?.nodes?.length ?? 0) > 0 ? 'workflow' : NEW_AGENT_MODE
}

export function AgentBuilderPage() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const queryClient = useQueryClient()
  const { currentOrganization } = useOrganizationStore()
  const { success, error: errorNotif } = useNotifications()

  const isEditing = !!id
  const templateId = searchParams.get('template')

  // ── Agent metadata state ───────────────────────────────────────────────
  const [agentName, setAgentName] = useState('')
  const [agentDescription, setAgentDescription] = useState('')
  const [agentStatus, setAgentStatus] = useState<string>('draft')
  // A new agent starts autonomous: a goal, tools and a model, and it works
  // out the steps. Workflow is one click away on the mode switch.
  const [agentMode, setAgentMode] = useState<'workflow' | 'autonomous'>(NEW_AGENT_MODE)
  const [agentPersonality, setAgentSoul] = useState('')
  const [agentInstructions, setAgentInstructions] = useState('')
  const [agentToolIds, setAgentToolIds] = useState<string[]>([])
  // An autonomous agent's roles and strategy. A new agent starts with one
  // Main role, no model chosen yet, running Single.
  const [agentModels, setAgentModels] = useState<AgentModels>(newAgentModels)
  const [agentMemoryConfig, setAgentMemoryConfig] = useState<AgentMemoryConfig>({ enabled: false, autoSave: false })
  // The whole agentConfig as loaded (verify, constraints, run limits): a save sends it back whole.
  const [agentConfig, setAgentConfig] = useState<AutonomousConfigProps['agentConfig']>({ canCallAgents: false, canCreateAgents: false })

  const [showTestPanel, setShowTestPanel] = useState(false)
  const [agentVisibility, setAgentVisibility] = useState<VisibilityValue>({ visibility: 'org', teamId: null })
  const [showVisibility, setShowVisibility] = useState(false)
  // Set once the person picks who can use the agent; until then a new
  // agent follows its tools (private tools make it private).
  const [visibilityChosen, setVisibilityChosen] = useState(false)
  // Why the last save was refused, shown next to Save with the fix.
  const [saveError, setSaveError] = useState<string | null>(null)
  // A name another agent in the organization already has, refused on save.
  const [nameError, setNameError] = useState<string | null>(null)
  const [showSettings, setShowSettings] = useState(false)
  const orgRunLimits = useOrgRunLimits()

  // A new agent in an organization with no connection of its own starts on
  // the starter model (almyty's, with a free allowance), so it can be saved
  // and run at once. Once: a model the person picks or clears stays.
  const providersQuery = useProviderList()
  const cardsQuery = useModelCards()
  const [starterApplied, setStarterApplied] = useState(false)
  useEffect(() => {
    if (isEditing || starterApplied || !providersQuery.data || !cardsQuery.data) return
    const start = starterDefault(asProviderList(providersQuery.data), cardsQuery.data)
    if (!start) return
    setStarterApplied(true)
    setAgentModels((current) => {
      const main = current.roles.find((r) => r.purpose === 'main')
      if (!main || main.providerId || main.model || main.routing) return current
      return { ...current, roles: current.roles.map((r) => (r === main ? { ...r, providerId: start.providerId, model: start.model } : r)) }
    })
  }, [isEditing, starterApplied, providersQuery.data, cardsQuery.data])

  // ── Pipeline state (nodes, edges, undo/redo, CRUD) ─────────────────────
  const pipeline = useAgentPipeline()

  // Document title
  useEffect(() => {
    document.title = isEditing ? `Edit Agent | almyty` : `New Agent | almyty`
    return () => { document.title = 'almyty' }
  }, [isEditing])

  // Fetch existing agent when editing
  const {
    data: agentData,
    isLoading: isLoadingAgent,
    isError: agentError,
    error: agentErrorValue,
    refetch: refetchAgent,
  } = useQuery({
    queryKey: ['agent', id],
    queryFn: () => agentsApi.getById(id!),
    enabled: isEditing,
  })

  // Under the ['tools'] prefix, so a tool created or deleted on the
  // tools page (which invalidates ['tools']) shows up here. This used
  // to be a key of its own -- ['tools-list', orgId] -- that nothing
  // invalidated, so a tool created with the toast "ready to assign to
  // a gateway" was missing from this picker.
  const { data: rawTools } = useQuery({
    queryKey: ['tools', currentOrganization?.id, 'all'],
    queryFn: () => toolsApi.getAll(currentOrganization?.id),
    enabled: !!currentOrganization?.id,
  })
  const availableTools = Array.isArray(rawTools) ? rawTools : (rawTools as any)?.tools || []

  // A runner's tools (and any tool its owner kept to themselves) are
  // private, and the server only lets a private agent of the same owner use
  // them. So a new agent that uses one starts private instead of failing
  // its first save as Everyone; the person can still pick otherwise.
  const privateTools = privateToolsAmong(
    referencedToolIds(agentMode, agentToolIds, pipeline.nodes as Array<{ type?: string; data?: Record<string, unknown> }>),
    availableTools,
  )
  useEffect(() => {
    if (isEditing || visibilityChosen || privateTools.length === 0) return
    if (agentVisibility.visibility !== 'private') setAgentVisibility({ visibility: 'private', teamId: null })
  }, [isEditing, visibilityChosen, privateTools.length, agentVisibility.visibility])

  // Fetch available agents: a panelist or teammate role can be another agent
  const { data: rawAgents } = useQuery({
    queryKey: ['agents-list'],
    queryFn: () => agentsApi.getAll(),
  })
  const availableAgents = Array.isArray(rawAgents) ? rawAgents : (rawAgents as any)?.data || []

  // Fetch templates for template-based creation
  const { data: templatesData } = useQuery({
    ...agentTemplatesQuery,
    enabled: !!templateId && !isEditing,
  })

  // Initialize pipeline from fetched data, template, or defaults
  useEffect(() => {
    if (pipeline.initialized) return

    if (isEditing && agentData) {
      const agent = agentData as Agent
      setAgentName(agent.name)
      setAgentDescription(agent.description || '')
      setAgentStatus(agent.status)
      setAgentMode(agent.mode || 'workflow')
      setAgentSoul(agent.personality || '')
      setAgentInstructions(agent.instructions || '')
      setAgentToolIds(agent.toolIds || [])
      // Agent teammates are listed under Capabilities, as agents it may call.
      const split = splitAgentTeammates(modelsFromAgent(agent))
      setAgentModels(split.models)
      setAgentMemoryConfig(agent.memoryConfig || { enabled: false, autoSave: false })
      const loaded = agent.agentConfig || { canCallAgents: false, canCreateAgents: false }
      const callable = [...new Set([...(loaded.callableAgentIds ?? []), ...split.agentIds])]
      setAgentConfig(
        callable.length || loaded.callableAgentIds
          ? { ...loaded, callableAgentIds: callable, canCallAgents: callable.length > 0 }
          : loaded,
      )
      setAgentVisibility({ visibility: agent.visibility ?? 'org', teamId: agent.teamId ?? null })
      // A node written without a position or `data` (over the API or MCP) is laid out here.
      const pipelineNodes = storedCanvasNodes(agent.pipeline?.nodes as StoredPipelineNode[] | undefined, agent.pipeline?.edges)
      const pipelineEdges = (agent.pipeline?.edges || []).map((e: PipelineEdge) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle,
        targetHandle: e.targetHandle,
        label: e.label,
      }))
      pipeline.setNodes(pipelineNodes)
      pipeline.setEdges(pipelineEdges)
      pipeline.setInitialized(true)
    } else if (!isEditing && templateId && Array.isArray(templatesData)) {
      // Initialize from template
      const template = templatesData.find((t: any) => t.id === templateId)
      // A template that brings its own tools goes to its start page (below).
      if (template && !template.tools?.length) {
        setAgentName(template.name)
        setAgentDescription(template.description || '')
        // A template is the steps it lays out: a workflow, unless it says otherwise.
        setAgentMode(templateMode(template))
        const pipelineNodes = (template.pipeline?.nodes || []).map((n: any) => ({
          id: n.id,
          type: n.type,
          position: n.position,
          data: n.data || n.config || {},
        }))
        const pipelineEdges = (template.pipeline?.edges || []).map((e: any) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.sourceHandle,
          targetHandle: e.targetHandle,
          label: e.label,
        }))
        pipeline.setNodes(pipelineNodes)
        pipeline.setEdges(pipelineEdges)
        pipeline.setInitialized(true)
      }
    } else if (!isEditing && !templateId) {
      pipeline.setNodes(DEFAULT_PIPELINE_NODES.map((n) => ({
        id: n.id,
        type: n.type,
        position: n.position,
        data: n.data,
      })))
      pipeline.setEdges(DEFAULT_PIPELINE_EDGES.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
      })))
      pipeline.setInitialized(true)
    }
  }, [isEditing, agentData, pipeline.initialized, pipeline.setNodes, pipeline.setEdges, pipeline.setInitialized, templateId, templatesData])

  // A template that brings its own tools (ask-me-first brings its time
  // check) cannot be laid out here: the tools have to exist first. The
  // example's start page makes the draft, tools and all, and opens it.
  useEffect(() => {
    if (isEditing || !templateId || !Array.isArray(templatesData)) return
    const template = templatesData.find((t: any) => t.id === templateId)
    if (template?.tools?.length) navigate(`/start/${encodeURIComponent(template.id)}`, { replace: true })
  }, [isEditing, templateId, templatesData, navigate])

  // ── Validation ──────────────────────────────────────────────────────────
  // The graph rules live in validateWorkflowGraph, which mirrors the server's
  // AgentValidationHelper: everything it reports is a reason the save would
  // 400 anyway, so it costs no valid graph a save and earns the user the
  // answer before the round trip instead of after it.
  const validationIssues = useMemo(() => {
    const errors: BuilderIssue[] = []

    if (!agentName.trim()) {
      errors.push({ text: 'Name the agent', nodeIds: [] })
    }

    if (agentMode === 'workflow') {
      errors.push(
        ...workflowIssues(pipeline.nodes as GraphNode[], pipeline.edges as GraphEdge[], {
          // An organization default makes a bare Model Call node legitimate:
          // the engine resolves it, and the server's validator never had an
          // llm_call rule to begin with.
          hasDefaultRouting: Boolean(currentOrganization?.settings?.defaultRouting),
        }),
      )
    } else {
      // Autonomous mode validation
      if (!agentInstructions.trim()) {
        errors.push({ text: 'Write the instructions', nodeIds: [] })
      }
      errors.push(...modelsProblems(agentModels).map((text) => ({ text, nodeIds: [] })))
      errors.push(...memoryProblems(agentMemoryConfig).map((text) => ({ text, nodeIds: [] })))
      errors.push(...capabilityProblems(agentConfig).map((text) => ({ text, nodeIds: [] })))
    }

    return errors
  }, [agentName, agentMode, agentInstructions, agentModels, agentMemoryConfig, agentConfig, pipeline.nodes, pipeline.edges, currentOrganization?.settings?.defaultRouting])

  // Advisory items (a value read from a renamed field or a deleted step) are
  // on the list but do not hold the save back: the server accepts them.
  const validationErrors = useMemo(
    () => validationIssues.filter((issue) => !issue.advisory).map((issue) => issue.text),
    [validationIssues],
  )

  const canSave = validationErrors.length === 0

  // ── When the remaining steps become errors ──────────────────────────────
  //
  // A brand-new draft opened red: untouched fields reported as failures
  // before the user had done anything. A blank form has not failed
  // validation, it has not been filled in yet, and red on first paint is how
  // people learn to ignore red, which costs us the banners that are real.
  //
  // So the same list is shown in a neutral, forward-looking voice until the
  // user has either been in one of these fields or pressed Save. Nothing
  // about the rule changes: canSave still gates the mutation, and Save still
  // refuses and still explains.
  const [saveAttempted, setSaveAttempted] = useState(false)
  // Typing a name and clearing it again is a field left empty, not a fresh draft.
  const [nameEdited, setNameEdited] = useState(false)

  // An agent loaded from the server is not a blank draft: whatever is wrong
  // with it is wrong with saved data, and worth saying plainly at once.
  const draftTouched = useMemo(() => {
    const signals = [
      nameEdited || agentName.trim() !== '',
      agentDescription.trim() !== '',
      agentInstructions.trim() !== '',
      agentPersonality.trim() !== '',
      // Anything beyond the starting Main role with no model chosen.
      agentModels.strategy !== 'single' ||
        agentModels.roles.length !== 1 ||
        agentModels.roles.some((r) => Boolean(r.providerId || r.routing || r.agentId)),
      agentToolIds.length > 0,
      // The first history entry is the starting graph, so this only turns
      // true once a node or an edge has actually been changed.
      pipeline.canUndo,
    ]
    return signals.some(Boolean)
  }, [
    agentName,
    nameEdited,
    agentDescription,
    agentInstructions,
    agentPersonality,
    agentModels,
    agentToolIds.length,
    pipeline.canUndo,
  ])

  const showValidationErrors = isEditing || saveAttempted || draftTouched

  // An item about a step takes the user to it: selecting the node opens its
  // settings, which is where the fix is, and the view centres on it. With
  // two Model Calls, this -- not a node id in the text -- is how the user
  // learns which one the item means.
  const goToIssue = useCallback(
    (issue: BuilderIssue) => {
      const node = pipeline.nodes.find((n) => n.id === issue.nodeIds[0])
      if (!node) return
      pipeline.setSelectedNode(node)
      pipeline.reactFlowInstance?.fitView({
        nodes: issue.nodeIds.map((id) => ({ id })),
        padding: 0.6,
        maxZoom: 1.2,
        duration: 300,
      })
    },
    [pipeline.nodes, pipeline.setSelectedNode, pipeline.reactFlowInstance],
  )

  // Outline the steps the list is about, once the list is shown as errors.
  // A fresh draft stays calm: its steps are a to-do list, not a failure.
  const canvasNodes = useMemo(() => {
    if (!showValidationErrors) return pipeline.nodes
    const flagged = new Set(validationIssues.flatMap((issue) => issue.nodeIds))
    if (!flagged.size) return pipeline.nodes
    return pipeline.nodes.map((node) =>
      flagged.has(node.id)
        ? {
            ...node,
            className: [node.className, 'rounded-xl ring-2 ring-destructive ring-offset-2 ring-offset-background']
              .filter(Boolean)
              .join(' '),
          }
        : node,
    )
  }, [pipeline.nodes, validationIssues, showValidationErrors])

  // Build pipeline payload
  const buildPipeline = () => {
    const viewport = pipeline.reactFlowInstance?.getViewport()
    return {
      nodes: pipeline.nodes.map((n) => ({
        id: n.id,
        type: n.type as PipelineNode['type'],
        position: n.position,
        data: n.data as Record<string, any>,
      })),
      edges: pipeline.edges.map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: e.sourceHandle || undefined,
        targetHandle: e.targetHandle || undefined,
        label: (e.label as string) || undefined,
      })),
      viewport: viewport ? { x: viewport.x, y: viewport.y, zoom: viewport.zoom } : undefined,
    }
  }

  // Save mutation
  const saveMutation = useMutation({
    // `override` carries a visibility chosen in the same click as the save
    // ("Make it private and save"), before the state update has landed.
    mutationFn: async (override: { visibility?: VisibilityValue } | void) => {
      const visibility = override?.visibility ?? agentVisibility
      const payload: any = {
        name: agentName,
        description: agentDescription || undefined,
        mode: agentMode,
        // Sent on every save: 'private' makes the agent the saver's alone,
        // and an edit must not quietly reset an existing scope.
        visibility: visibility.visibility,
        teamId: visibility.teamId,
      }

      if (agentMode === 'workflow') {
        payload.pipeline = buildPipeline()
        // Run limits and the rest of agentConfig, saved back whole.
        payload.agentConfig = agentConfig
      } else {
        // Autonomous mode -- save instructions + soul + tools + models (Always on has its own page)
        payload.personality = agentPersonality || undefined
        payload.instructions = agentInstructions
        payload.toolIds = agentToolIds
        payload.memoryConfig = agentMemoryConfig
        payload.agentConfig = agentConfig
        // The roles and their strategy are the source of truth for which
        // models run; the server mirrors the main role into modelConfig.
        // Collaboration is what the roles replaced, so it is cleared.
        payload.models = modelsPayload(agentModels)
        payload.collaboration = null
        // Keep a minimal pipeline for backward compat
        payload.pipeline = payload.pipeline || { nodes: [], edges: [] }
      }

      if (isEditing) {
        return agentsApi.update(id!, payload)
      } else {
        return agentsApi.create(payload, currentOrganization?.id)
      }
    },
    onSuccess: async (res) => {
      setSaveError(null)
      setNameError(null)
      success('Saved', `Agent "${agentName}" saved successfully.`)
      await queryClient.invalidateQueries({ queryKey: ['agents'] })
      if (!isEditing) {
        captureEvent('agent_created')
        const newAgent = res
        if (newAgent?.id) {
          navigate(`/agents/${newAgent.id}/edit`, { replace: true })
        }
      } else {
        await queryClient.invalidateQueries({ queryKey: ['agent', id] })
      }
    },
    onError: (err: any) => {
      const message = getApiErrorMessage(err, 'Failed to save agent')
      // Another agent here has this name: said beside the name, where it is fixed.
      if (err?.response?.status === 409) {
        setNameError(message)
        return
      }
      // Private tools in a shared agent: answered next to Save, with the fix.
      if (isPrivateReferenceRefusal(message)) {
        setSaveError(message)
        return
      }
      errorNotif('Save Failed', message)
    },
  })

  const handleSave = () => {
    if (!canSave) {
      // A refused save is the moment the remaining steps become errors, and
      // it still says which. The button only greys out once they are on
      // screen, so there is always a way to ask and always an answer.
      setSaveAttempted(true)
      errorNotif('Not ready to save yet', validationErrors.join(' · '))
      return
    }
    saveMutation.mutate()
  }

  const handleExport = async () => {
    try {
      const exportData = await agentsApi.exportAgent(id!)
      const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${agentName.replace(/[^a-z0-9]/gi, '_').toLowerCase()}.json`
      a.click()
      URL.revokeObjectURL(url)
      success('Exported', 'Agent JSON downloaded.')
    } catch (err: any) {
      errorNotif('Export Failed', err?.message || 'Failed to export agent')
    }
  }

  // Until the loaded agent is in the form: one render with a new agent's
  // defaults would mount the autonomous form empty, and sections that open
  // for what an agent has (its teammates) would start closed.
  if (isEditing && (isLoadingAgent || (agentData && !pipeline.initialized))) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-64px)]">
        <LoadingSpinner size="lg" />
      </div>
    )
  }

  // An agent that no longer exists.
  //
  // The init effect only runs when `agentData` is present, and its other
  // branches are for the create path, so a 404 left the canvas empty,
  // the name field blank and a validation banner up -- with nothing
  // saying the agent was gone, and Save still PATCHing an id that is not
  // there. The detail page already guards this; the builder did not.
  if (isEditing && agentError) {
    return (
      <div className="p-6">
        <QueryError
          error={agentErrorValue}
          onRetry={() => refetchAgent()}
          title="Couldn't open that agent"
        />
      </div>
    )
  }

  return (
    // An autonomous agent is a form: below md the page grows with it and
    // scrolls as one, toolbar included, so a 640px phone gives the form the
    // screen instead of a strip under a fixed toolbar. The workflow canvas
    // needs a fixed height at every width.
    <div className={cn('flex flex-col', agentMode === 'autonomous' ? BUILDER_FORM_HEIGHT : 'h-[calc(100vh-64px)]')}>
      {/* Top Bar */}
      <BuilderToolbar
        agentName={agentName}
        onAgentNameChange={(name) => {
          setAgentName(name)
          setNameEdited(true)
          setNameError(null)
        }}
        nameError={nameError}
        agentStatus={agentStatus}
        agentMode={agentMode}
        onAgentModeChange={setAgentMode}
        canUndo={pipeline.canUndo}
        canRedo={pipeline.canRedo}
        undo={pipeline.undo}
        redo={pipeline.redo}
        isEditing={isEditing}
        id={id}
        agentVersion={agentData ? (agentData as Agent).version || '1.0.0' : undefined}
        showTestPanel={showTestPanel}
        onToggleTestPanel={() => setShowTestPanel(!showTestPanel)}
        saveDisabled={!canSave && showValidationErrors}
        isSaving={saveMutation.isPending}
        onSave={handleSave}
        onExport={handleExport}
        onBack={() => navigate('/agents')}
        visibility={agentVisibility.visibility}
        visibilityOpen={showVisibility}
        onVisibilityClick={() => setShowVisibility((open) => !open)}
        settingsOpen={showSettings}
        onSettingsClick={agentMode === 'workflow' ? () => setShowSettings((open) => !open) : undefined}
      />

      {/*
        One list, two voices. On an untouched new draft these are the steps
        that are left, drawn like any other hint on the page; once the user
        has been in a field or pressed Save they are errors, and the styling
        says so. Both render the same strings, so nothing is hidden either
        way and Save is gated by canSave in both.
      */}
      {validationIssues.length > 0 && (
        <NextStepsBar issues={validationIssues} asErrors={showValidationErrors} onGoTo={goToIssue} />
      )}

      {/*
        A save the server refused because the agent shares private tools.
        Said here, next to Save, with the one-click fix: the agent becomes
        private to its owner, which is what lets it use them.
      */}
      {saveError && (
        <div
          role="alert"
          className="px-4 py-3 border-b border-destructive/40 bg-destructive/5 text-sm flex flex-wrap items-center gap-3 shrink-0"
        >
          <span className="flex-1 min-w-0">{saveError}</span>
          {agentVisibility.visibility !== 'private' && (
            <Button
              size="sm"
              disabled={saveMutation.isPending}
              onClick={() => {
                const next: VisibilityValue = { visibility: 'private', teamId: null }
                setVisibilityChosen(true)
                setAgentVisibility(next)
                saveMutation.mutate({ visibility: next })
              }}
            >
              Make it private and save
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => setSaveError(null)}>
            Dismiss
          </Button>
        </div>
      )}

      {/*
        Who can see and use the agent, opened from the toolbar. Inline under
        the toolbar rather than in a dialog so the canvas stays in view.
      */}
      {showVisibility && (
        <div
          id="agent-visibility-panel"
          role="region"
          aria-label="Agent visibility"
          className="px-4 py-3 border-b bg-background shrink-0"
        >
          <VisibilityField
            organizationId={currentOrganization?.id ?? ''}
            value={agentVisibility}
            onChange={(next) => {
              setVisibilityChosen(true)
              setAgentVisibility(next)
            }}
            noun="this agent"
          />
          {privateTools.length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              It uses tools only you can use ({privateTools.map((t: { name: string }) => t.name).join(', ')}), so only a
              private agent can use them.
            </p>
          )}
        </div>
      )}
      {/*
        A workflow agent's own settings: the same Run limits card the
        autonomous page shows in its body (summary first, fields under
        Advanced), inline under the toolbar so the canvas stays in view.
        Workflow runs honour these limits; without this they could only be
        set through the API.
      */}
      {agentMode === 'workflow' && showSettings && (
        <div
          id="agent-settings-panel"
          role="region"
          aria-label="Agent settings"
          className="px-4 py-3 border-b bg-background shrink-0 max-h-[60vh] overflow-y-auto"
        >
          <div className="max-w-4xl mx-auto">
            <RunLimitsSection
              value={agentConfig.runLimits ?? {}}
              onChange={(runLimits) => setAgentConfig({ ...agentConfig, runLimits })}
              inherited={orgRunLimits}
            />
          </div>
        </div>
      )}
      {/* A draft made from a website example: what it needs, and what a run costs. */}
      {isEditing && typeof (agentData as Agent | undefined)?.metadata?.templateId === 'string' && (
        <TemplateDraftNotice
          templateId={(agentData as Agent).metadata!.templateId}
          models={agentModels}
          toolIds={agentToolIds}
        />
      )}
      {/* Main content: Workflow pipeline or Autonomous config */}
      {agentMode === 'autonomous' ? (
        <AutonomousConfig
          agentId={id}
          personality={agentPersonality}
          onPersonalityChange={setAgentSoul}
          instructions={agentInstructions}
          onInstructionsChange={setAgentInstructions}
          models={agentModels}
          onModelsChange={setAgentModels}
          toolIds={agentToolIds}
          onToolIdsChange={setAgentToolIds}
          tools={availableTools}
          memoryConfig={agentMemoryConfig}
          onMemoryConfigChange={setAgentMemoryConfig}
          agentConfig={agentConfig}
          onAgentConfigChange={setAgentConfig}
          availableAgents={availableAgents}
        />
      ) : (
        <CanvasArea
          // Restores the position the graph was saved at. buildPipeline has
          // always written this and nothing read it back.
          savedViewport={agentData?.pipeline?.viewport}
          nodes={canvasNodes}
          edges={pipeline.edges}
          onNodesChange={pipeline.onNodesChange}
          onEdgesChange={pipeline.onEdgesChange}
          onConnect={pipeline.onConnect}
          onNodeClick={pipeline.onNodeClick}
          onPaneClick={pipeline.onPaneClick}
          onDrop={pipeline.onDrop}
          onDragOver={pipeline.onDragOver}
          reactFlowWrapper={pipeline.reactFlowWrapper}
          setReactFlowInstance={pipeline.setReactFlowInstance}
          selectedNode={pipeline.selectedNode}
          setSelectedNode={pipeline.setSelectedNode}
          onUpdateNode={pipeline.onUpdateNode}
          onDeleteNode={pipeline.onDeleteNode}
          // Undefined until the list loaded, so a tool step's tool is not called deleted early.
          tools={rawTools ? availableTools : undefined}
        />
      )}

      {/* Test Panel */}
      {showTestPanel && isEditing && agentMode === 'workflow' && (
        <TestPanel
          agentId={id!}
          inputSchema={inputSchemaOf(pipeline.nodes)}
          onClose={() => setShowTestPanel(false)}
        />
      )}
    </div>
  )
}
