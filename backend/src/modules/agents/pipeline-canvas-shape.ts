/**
 * A pipeline in the shape the builder writes and the canvas draws: every
 * node with a position and a `data` object.
 *
 * The engine reads a node's settings from `data` or `config`, and needs no
 * position, so a pipeline written over the API or MCP (`config`, no
 * position) ran fine and then broke the agent page: ReactFlow read
 * `position.x` of undefined ("Failed to render pipeline canvas"). Filled
 * in when the pipeline is saved, laid out like the frontend's fallback
 * (frontend/src/lib/pipeline-canvas-nodes.ts): one column per step of
 * depth from the inputs, one row per step in that column. A node that has
 * a position and `data` is left exactly as it is.
 */

export const COLUMN_WIDTH = 280;
export const ROW_HEIGHT = 140;

type AnyNode = { id: string; type?: string; position?: any; data?: any; config?: any; label?: unknown; [key: string]: any };
type AnyEdge = { source: string; target: string; [key: string]: any };

function hasPosition(position: any): boolean {
  return !!position && Number.isFinite(position.x) && Number.isFinite(position.y);
}

function depths(nodes: AnyNode[], edges: AnyEdge[]): Map<string, number> {
  const ids = new Set(nodes.map((n) => n.id));
  const incoming = new Map<string, string[]>();
  for (const e of edges) {
    if (!e || !ids.has(e.source) || !ids.has(e.target)) continue;
    incoming.set(e.target, [...(incoming.get(e.target) ?? []), e.source]);
  }
  const depth = new Map<string, number>();
  const visiting = new Set<string>();
  const of = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const parents = incoming.get(id) ?? [];
    const d = parents.length ? Math.max(...parents.map(of)) + 1 : 0;
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const n of nodes) of(n.id);
  return depth;
}

/** The pipeline with every node positioned and carrying `data`. Never mutates its argument. */
export function withCanvasShape<P extends { nodes?: any[]; edges?: any[] } | null | undefined>(pipeline: P): P {
  if (!pipeline || !Array.isArray(pipeline.nodes)) return pipeline;
  const nodes = pipeline.nodes as AnyNode[];
  const needsLayout = nodes.some((n) => n && !hasPosition(n.position));
  const needsData = nodes.some((n) => n && (!n.data || typeof n.data !== 'object'));
  if (!needsLayout && !needsData) return pipeline;

  const depth = needsLayout ? depths(nodes.filter(Boolean), Array.isArray(pipeline.edges) ? pipeline.edges : []) : new Map<string, number>();
  const rows = new Map<number, number>();
  const shaped = nodes.map((n) => {
    if (!n || typeof n !== 'object') return n;
    const out: AnyNode = { ...n };
    if (!hasPosition(n.position)) {
      const d = depth.get(n.id) ?? 0;
      const row = rows.get(d) ?? 0;
      rows.set(d, row + 1);
      out.position = { x: d * COLUMN_WIDTH, y: row * ROW_HEIGHT };
    }
    if (!n.data || typeof n.data !== 'object') {
      const data = { ...(n.config && typeof n.config === 'object' ? n.config : {}) };
      if (data.label === undefined && typeof n.label === 'string') data.label = n.label;
      out.data = data;
    }
    return out;
  });
  return { ...pipeline, nodes: shaped };
}
