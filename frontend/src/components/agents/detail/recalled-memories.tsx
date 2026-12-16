import { Link } from 'react-router-dom'

import type { AgentRunStep } from '@/types'

export type RecalledMemory = { id: string; kind?: string; text?: string; savedAt?: string; savedByRun?: string }

/** The memories a `memory_recall` step read, as the backend records them (agent-memory.keeper.ts recalledMemoryOf). */
export function recalledMemoriesOf(step: Pick<AgentRunStep, 'type' | 'output'>): RecalledMemory[] {
  if (step.type !== 'memory_recall' || !step.output || typeof step.output !== 'object') return []
  const list = (step.output as any).memories
  return Array.isArray(list) ? list.filter((m: any) => m && typeof m.id === 'string') : []
}

/** "Dec 16": the day a memory was saved, or null for no date. */
export function savedDay(iso: string | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (isNaN(d.getTime())) return null
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

/**
 * Which saved memories a run read at its start, and which run saved each:
 * recall provenance, on the step that looked them up. "User is vegetarian
 * · saved by run d29a8c1c · Dec 16". The run is a link when it is one of
 * this agent's own (its own memory), so it opens on this page.
 */
export function RecalledMemories({
  step,
  index,
  agentId,
}: {
  step: Pick<AgentRunStep, 'type' | 'input' | 'output'>
  index: number
  agentId?: string
}) {
  const memories = recalledMemoriesOf(step)
  if (!memories.length) return null
  const ownRuns = !!agentId && (step.input as any)?.scope === 'agent'
  return (
    <ul className="mt-1 space-y-0.5" data-testid={`run-step-${index}-memories`}>
      {memories.map((m) => {
        const day = savedDay(m.savedAt)
        const run = m.savedByRun ? m.savedByRun.slice(0, 8) : null
        return (
          <li key={m.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span>{m.text || 'A saved memory'}</span>
            {(run || day) && (
              <span className="text-xs text-muted-foreground">
                {run ? (
                  <>
                    saved by run{' '}
                    {ownRuns ? (
                      <Link to={`/agents/${agentId}/runs/${m.savedByRun}`} className="font-mono text-primary hover:underline">
                        {run}
                      </Link>
                    ) : (
                      <span className="font-mono">{run}</span>
                    )}
                    {day ? ` · ${day}` : ''}
                  </>
                ) : (
                  `saved ${day}`
                )}
              </span>
            )}
          </li>
        )
      })}
    </ul>
  )
}