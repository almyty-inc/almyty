/**
 * AutonomousConfig: the configuration sections of an autonomous agent.
 *
 * In order: Work mode (the mode first, then the model slots it needs),
 * Instructions, Personality & style, the verifier panel when there is one,
 * Memory, Capabilities, Run limits and Always on. All state is owned by
 * the parent (AgentBuilderPage) and threaded via props.
 */
import { Link } from 'react-router-dom'

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Textarea } from '@/components/ui/textarea'
import { VerifierPanelList } from '@/components/agents/verifier-panel'
import { RunLimitsSection, useOrgRunLimits, type RunLimitsConfig } from '@/components/agents/builder/run-limits-section'
import { WorkModeSection } from '@/components/agents/builder/work-mode-section'
import { MemorySection } from '@/components/agents/builder/memory-section'
import { CapabilitiesSection } from '@/components/agents/builder/capabilities-section'
import type { AgentMemoryConfig, AgentModels } from '@/types/agent-models'
import type { Agent } from '@/types'
import { AlwaysOnCard } from '@/components/agents/detail/always-on-card'

export interface AutonomousConfigProps {
  agentId?: string
  personality: string
  onPersonalityChange: (v: string) => void
  instructions: string
  onInstructionsChange: (v: string) => void
  models: AgentModels
  onModelsChange: (v: AgentModels) => void
  toolIds: string[]
  onToolIdsChange: (v: string[]) => void
  tools: any[]
  memoryConfig: AgentMemoryConfig
  onMemoryConfigChange: (v: AgentMemoryConfig) => void
  agentConfig: Omit<NonNullable<Agent['agentConfig']>, 'runnerLabels'> & {
    /** Machine label requirements: typed as `gpu=yes, os=mac`, stored by the server as an object. */
    runnerLabels?: Record<string, string> | string
    runLimits?: RunLimitsConfig
  }
  onAgentConfigChange: (v: AutonomousConfigProps['agentConfig']) => void
  /** The organization's agents: the ones it may call, and what a panelist can be. */
  availableAgents: any[]
  // Always on is edited on its own page (/agents/:id/always-on); the
  // builder shows its card.
}

export function AutonomousConfig({
  agentId,
  personality, onPersonalityChange,
  instructions, onInstructionsChange,
  models, onModelsChange,
  toolIds, onToolIdsChange, tools,
  memoryConfig, onMemoryConfigChange,
  agentConfig, onAgentConfigChange,
  availableAgents,
}: AutonomousConfigProps) {
  // The organization's defaults sit above this agent's limits; the run
  // limits line counts them in, so it says what a run will really get.
  const orgRunLimits = useOrgRunLimits()

  return (
    <div className="flex-1 overflow-y-auto p-4 sm:p-6 max-w-4xl mx-auto w-full space-y-6">
      <WorkModeSection
        models={models}
        onChange={onModelsChange}
        agentId={agentId}
        availableAgents={availableAgents}
        // Until the organization's tools have loaded there is nothing to judge by.
        agentTools={!tools?.length && (toolIds.length || agentConfig.apiIds?.length) ? undefined : (tools ?? []).filter((t) => toolIds.includes(t.id) || (t.apiId && (agentConfig.apiIds ?? []).includes(t.apiId)))}
      />

      {/* Prose, so the body font, not the code font: these are read and
          written as sentences. */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Instructions</CardTitle>
          <CardDescription>What the agent should do: its goals, tasks and steps.</CardDescription>
        </CardHeader>
        <CardContent>
          <Textarea value={instructions} onChange={(e) => onInstructionsChange(e.target.value)}
            aria-label="Instructions"
            placeholder="You are a helpful assistant that..."
            className="min-h-[200px] text-sm leading-6" />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Personality & style</CardTitle>
          <CardDescription>Personality, tone and boundaries: who the agent is.</CardDescription>
        </CardHeader>
        <CardContent>
          <Textarea value={personality} onChange={(e) => onPersonalityChange(e.target.value)}
            aria-label="Personality and style"
            placeholder="Optional: tone and style, like 'warm, brief, no jargon'"
            className="min-h-[120px] text-sm leading-6" />
        </CardContent>
      </Card>

      {/* The verifier panel is saved with the agent as it is; it is changed on the overview. */}
      {agentConfig.verify?.enabled && (
        <Card data-testid="verifier-card">
          <CardHeader>
            <CardTitle className="text-base">Verifier panel</CardTitle>
            <CardDescription className="text-xs">These models check every final answer before it goes out.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <VerifierPanelList verify={agentConfig.verify} />
            {agentId && (
              <Link to={`/agents/${agentId}`} className="inline-block text-xs text-primary hover:underline">
                Change it on the agent's overview
              </Link>
            )}
          </CardContent>
        </Card>
      )}

      <MemorySection value={memoryConfig} onChange={onMemoryConfigChange} />

      <CapabilitiesSection
        agentId={agentId}
        toolIds={toolIds}
        onToolIdsChange={onToolIdsChange}
        tools={tools}
        agentConfig={agentConfig}
        onAgentConfigChange={(next) => onAgentConfigChange({ ...agentConfig, ...next })}
        availableAgents={availableAgents}
      />

      {/* Run limits: the ceilings a run cannot exceed. Next to capabilities
          on purpose: what an agent may do and how far it may go are the
          same decision. */}
      <RunLimitsSection
        value={agentConfig.runLimits ?? {}}
        onChange={(runLimits) => onAgentConfigChange({ ...agentConfig, runLimits })}
        inherited={orgRunLimits}
      />

      <AlwaysOnCard agentId={agentId} />

      <div className="h-8" />
    </div>
  )
}
