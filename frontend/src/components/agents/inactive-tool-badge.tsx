/**
 * The "Inactive" mark on a tool an agent was given but does not use: one
 * that is turned off, not turned on yet, deprecated, or deleted. Only an
 * active tool is offered to an agent's model or run by a workflow step (the
 * server's agent-tool-scope.ts). Shown on the agent's Tools and APIs and on
 * a workflow's tool step on the canvas, in the same words.
 */
import { createContext } from 'react'

import { Badge } from '@/components/ui/badge'

/**
 * Why the agent does not use a tool it was given, or null when it does.
 * `undefined` is a tool no longer listed: deleted, or out of your reach.
 */
export function inactiveToolNote(tool: { status?: string } | undefined): string | null {
  if (!tool) return 'Deleted or no longer available. The agent does not use it.'
  if (tool.status && tool.status !== 'active') return 'Not turned on in Tools. The agent does not use it until it is.'
  return null
}

export function InactiveToolBadge({ note }: { note: string | null }) {
  if (!note) return null
  return (
    <Badge variant="warning" className="shrink-0 px-1 py-0 text-[10px] font-medium" title={note}>
      Inactive
    </Badge>
  )
}

/**
 * The organization's tools as the canvas's nodes read them, or undefined
 * while the list has not loaded (a tool missing from a list that has not
 * loaded yet is not known to be deleted).
 */
export const CanvasToolsContext = createContext<Array<{ id: string; status?: string }> | undefined>(undefined)
