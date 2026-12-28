/**
 * The Output step on the canvas says what the run returns. A structured
 * mapping (one value per field, as an agent made over MCP writes it)
 * printed "[object Object]" (Second Look 2 Challengers).
 */
import React from 'react'
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ReactFlowProvider } from '@xyflow/react'

import { OutputNode, describeOutputMapping } from '../output-node'

const props = (data: Record<string, unknown>) =>
  ({
    id: 'out',
    type: 'output',
    data,
    selected: false,
    zIndex: 0,
    isConnectable: true,
    xPos: 0,
    yPos: 0,
    dragging: false,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
  }) as any

function renderNode(data: Record<string, unknown>) {
  return render(
    <ReactFlowProvider>
      <OutputNode {...props(data)} />
    </ReactFlowProvider>,
  )
}

describe('OutputNode', () => {
  it('names the fields of a structured mapping instead of [object Object]', () => {
    renderNode({ mapping: { claude: '{{nodes.claude.output}}', gpt: '{{nodes.gpt.output}}' } })
    const text = screen.getByTestId('output-node-mapping').textContent ?? ''
    expect(text).not.toContain('[object Object]')
    expect(text).toBe('Fields: claude, gpt')
  })

  it('shows a template mapping as written, cut to fit', () => {
    renderNode({ mapping: '{{nodes.merge.output}}' })
    expect(screen.getByTestId('output-node-mapping').textContent).toBe('{{nodes.merge.output}}')
    expect(describeOutputMapping('x'.repeat(50))).toBe(`${'x'.repeat(40)}...`)
  })

  it('says when there is no mapping', () => {
    renderNode({})
    expect(screen.getByTestId('output-node-mapping').textContent).toBe('No mapping')
    expect(describeOutputMapping({})).toBe('No mapping')
    expect(describeOutputMapping(['a', 'b'])).toBe('2 items')
  })
})
