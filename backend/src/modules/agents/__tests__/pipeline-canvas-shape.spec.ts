import { COLUMN_WIDTH, ROW_HEIGHT, withCanvasShape } from '../pipeline-canvas-shape';

/**
 * A workflow written over MCP (settings under `config`, no positions)
 * ran, then broke the agent page's canvas. Saving fills both in.
 */
describe('withCanvasShape', () => {
  // The shape create_agent wrote in the Second Look test: two model steps in parallel.
  const mcpPipeline: { nodes: any[]; edges: any[] } = {
    nodes: [
      { id: 'in', type: 'input', config: {} },
      { id: 'claude', type: 'llm_call', label: 'Claude', config: { model: 'claude-opus-5-6' } },
      { id: 'gpt', type: 'llm_call', config: { model: 'gpt-6.3-astra', label: 'GPT' } },
      { id: 'out', type: 'output', config: { template: '{{claude}} {{gpt}}' } },
    ],
    edges: [
      { id: 'e1', source: 'in', target: 'claude' },
      { id: 'e2', source: 'in', target: 'gpt' },
      { id: 'e3', source: 'claude', target: 'out' },
      { id: 'e4', source: 'gpt', target: 'out' },
    ],
  };

  it('lays the nodes out by depth, one row per node in a column', () => {
    const shaped = withCanvasShape(mcpPipeline);
    const at = Object.fromEntries(shaped.nodes.map((n: any) => [n.id, n.position]));
    expect(at.in).toEqual({ x: 0, y: 0 });
    expect(at.claude).toEqual({ x: COLUMN_WIDTH, y: 0 });
    expect(at.gpt).toEqual({ x: COLUMN_WIDTH, y: ROW_HEIGHT });
    expect(at.out).toEqual({ x: 2 * COLUMN_WIDTH, y: 0 });
  });

  it('gives each node `data` from its `config`, with the node label', () => {
    const shaped = withCanvasShape(mcpPipeline);
    const claude = shaped.nodes.find((n: any) => n.id === 'claude');
    expect(claude.data).toEqual({ model: 'claude-opus-5-6', label: 'Claude' });
    // The engine still reads `config`; it stays.
    expect(claude.config).toEqual({ model: 'claude-opus-5-6' });
    expect(shaped.nodes.find((n: any) => n.id === 'gpt').data.label).toBe('GPT');
  });

  it('leaves a builder pipeline exactly as it is', () => {
    const built = { nodes: [{ id: 'a', type: 'input', position: { x: 10, y: 20 }, data: { label: 'In' } }], edges: [] };
    expect(withCanvasShape(built)).toBe(built);
  });

  it('keeps the positions a node has, and does not change its argument', () => {
    const mixed: { nodes: any[]; edges: any[] } = { nodes: [{ id: 'a', type: 'input', position: { x: 5, y: 5 }, data: {} }, { id: 'b', type: 'output', config: {} }], edges: [{ source: 'a', target: 'b' }] };
    const copy = JSON.parse(JSON.stringify(mixed));
    const shaped = withCanvasShape(mixed);
    expect(shaped.nodes[0].position).toEqual({ x: 5, y: 5 });
    expect(shaped.nodes[1].position).toEqual({ x: COLUMN_WIDTH, y: 0 });
    expect(mixed).toEqual(copy);
  });

  it('survives a cycle and edges to nodes that do not exist', () => {
    const odd: { nodes: any[]; edges: any[] } = { nodes: [{ id: 'a', type: 'loop' }, { id: 'b', type: 'transform' }], edges: [{ source: 'a', target: 'b' }, { source: 'b', target: 'a' }, { source: 'x', target: 'a' }] };
    const shaped = withCanvasShape(odd);
    for (const n of shaped.nodes) {
      expect(Number.isFinite(n.position.x)).toBe(true);
      expect(Number.isFinite(n.position.y)).toBe(true);
    }
  });

  it('passes an empty or missing pipeline through', () => {
    expect(withCanvasShape(undefined)).toBeUndefined();
    expect(withCanvasShape({ nodes: [], edges: [] })).toEqual({ nodes: [], edges: [] });
  });
});
