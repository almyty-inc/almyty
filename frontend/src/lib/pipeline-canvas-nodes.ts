/**
 * A stored pipeline's nodes in the shape the canvas draws: each with a
 * position and a `data` object.
 *
 * The builder always writes both. A pipeline written through the API or
 * MCP may carry a node's settings under `config` and no position at all;
 * ReactFlow then read `position.x` of undefined and the agent page showed
 * "Failed to render pipeline canvas". The backend now fills both in when
 * it saves (agents/pipeline-canvas-shape.ts); this covers pipelines saved
 * before that, laid out the same way: one column per step of depth from
 * the inputs, one row per step in that column.
 */

export interface StoredPipelineNode {
  id: string
  type: string
  position?: { x?: unknown; y?: unknown } | null
  data?: Record<string, unknown> | null
  config?: Record<string, unknown> | null
  label?: string
}

export interface StoredPipelineEdge {
  source: string
  target: string
}

export const COLUMN_WIDTH = 280
export const ROW_HEIGHT = 140

function hasPosition(position: StoredPipelineNode['position']): position is { x: number; y: number } {
  return !!position && Number.isFinite(position.x) && Number.isFinite(position.y)
}

/** Each node's depth from the nodes nothing points at, following the edges (cycles cut). */
function depths(nodes: StoredPipelineNode[], edges: StoredPipelineEdge[]): Map<string, number> {
  const ids = new Set(nodes.map((n) => n.id))
  const incoming = new Map<string, string[]>()
  for (const e of edges) {
    if (!ids.has(e.source) || !ids.has(e.target)) continue
    incoming.set(e.target, [...(incoming.get(e.target) ?? []), e.source])
  }
  const depth = new Map<string, number>()
  const visiting = new Set<string>()
  const of = (id: string): number => {
    const known = depth.get(id)
    if (known !== undefined) return known
    if (visiting.has(id)) return 0
    visiting.add(id)
    const parents = incoming.get(id) ?? []
    const d = parents.length ? Math.max(...parents.map(of)) + 1 : 0
    visiting.delete(id)
    depth.set(id, d)
    return d
  }
  for (const n of nodes) of(n.id)
  return depth
}

/** A position for every node that has none, laid out by depth. */
export function layoutPositions(nodes: StoredPipelineNode[], edges: StoredPipelineEdge[]): Map<string, { x: number; y: number }> {
  const depth = depths(nodes, edges)
  const rows = new Map<number, number>()
  const out = new Map<string, { x: number; y: number }>()
  for (const n of nodes) {
    const d = depth.get(n.id) ?? 0
    const row = rows.get(d) ?? 0
    rows.set(d, row + 1)
    out.set(n.id, { x: d * COLUMN_WIDTH, y: row * ROW_HEIGHT })
  }
  return out
}

/** The nodes as the canvas draws them. */
export function canvasNodes(
  nodes: StoredPipelineNode[] | null | undefined,
  edges: StoredPipelineEdge[] | null | undefined,
): Array<{ id: string; type: string; position: { x: number; y: number }; data: Record<string, unknown> }> {
  const list = Array.isArray(nodes) ? nodes.filter((n) => n && typeof n.id === 'string') : []
  const laidOut = list.some((n) => !hasPosition(n.position)) ? layoutPositions(list, Array.isArray(edges) ? edges : []) : null
  return list.map((n) => {
    const data = { ...(n.data && typeof n.data === 'object' ? n.data : n.config && typeof n.config === 'object' ? n.config : {}) }
    if (data.label === undefined && typeof n.label === 'string') data.label = n.label
    return {
      id: n.id,
      type: n.type,
      position: hasPosition(n.position) ? { x: n.position.x, y: n.position.y } : laidOut!.get(n.id)!,
      data,
    }
  })
}
