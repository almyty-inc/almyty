import { describe, expect, it } from 'vitest'
import { COLUMN_WIDTH, ROW_HEIGHT, canvasNodes } from '../pipeline-canvas-nodes'

// A workflow written over MCP (settings under `config`, no positions) made
// the agent page show "Failed to render pipeline canvas".
describe('canvasNodes', () => {
  const nodes = [
    { id: 'in', type: 'input', config: {} },
    { id: 'claude', type: 'llm_call', label: 'Claude', config: { model: 'claude-opus-5-6' } },
    { id: 'gpt', type: 'llm_call', config: { model: 'gpt-6.3-astra' } },
    { id: 'out', type: 'output', config: {} },
  ]
  const edges = [
    { source: 'in', target: 'claude' },
    { source: 'in', target: 'gpt' },
    { source: 'claude', target: 'out' },
    { source: 'gpt', target: 'out' },
  ]

  it('gives every node a position, laid out by depth', () => {
    const out = canvasNodes(nodes, edges)
    expect(out.map((n) => n.position)).toEqual([
      { x: 0, y: 0 },
      { x: COLUMN_WIDTH, y: 0 },
      { x: COLUMN_WIDTH, y: ROW_HEIGHT },
      { x: 2 * COLUMN_WIDTH, y: 0 },
    ])
  })

  it('reads `data` from `config` when a node has none, with its label', () => {
    const out = canvasNodes(nodes, edges)
    expect(out[1].data).toEqual({ model: 'claude-opus-5-6', label: 'Claude' })
    expect(out[0].data).toEqual({})
  })

  it('keeps a builder node as it was', () => {
    const out = canvasNodes([{ id: 'a', type: 'input', position: { x: 7, y: 9 }, data: { label: 'In' } }], [])
    expect(out).toEqual([{ id: 'a', type: 'input', position: { x: 7, y: 9 }, data: { label: 'In' } }])
  })

  it('takes a missing pipeline as no nodes', () => {
    expect(canvasNodes(undefined, undefined)).toEqual([])
  })
})
