/**
 * A workflow's tool step whose tool is turned off, not turned on yet,
 * deprecated or deleted fails when a run reaches it (the server's
 * toolUnavailableError). The canvas marks it with the same Inactive badge
 * and the same words as the agent's Tools and APIs.
 */
import React from 'react'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { ReactFlowProvider } from '@xyflow/react'

import { ToolCallNode } from '..'
import { CanvasToolsContext } from '@/components/agents/inactive-tool-badge'
import { CanvasArea } from '@/components/agents/builder/canvas-area'

const nodeProps = {
  selected: false,
  zIndex: 0,
  isConnectable: true,
  positionAbsoluteX: 0,
  positionAbsoluteY: 0,
  dragging: false,
} as any

const tools = [
  { id: 't-on', name: 'ledger_open', status: 'active' },
  { id: 't-off', name: 'ledger_close', status: 'inactive' },
  { id: 't-draft', name: 'ledger_audit', status: 'draft' },
  { id: 't-old', name: 'ledger_export', status: 'deprecated' },
]

function drawStep(toolId: string | undefined, { list }: { list?: typeof tools } = { list: tools }) {
  return render(
    <ReactFlowProvider>
      <CanvasToolsContext.Provider value={list}>
        <ToolCallNode {...nodeProps} id="s1" type="tool_call" data={{ toolId, toolLabel: 'The step tool' }} />
      </CanvasToolsContext.Provider>
    </ReactFlowProvider>,
  )
}

describe('a tool step on the canvas', () => {
  it('leaves a step with an active tool unmarked', () => {
    drawStep('t-on')
    expect(screen.getByText('The step tool')).toBeInTheDocument()
    expect(screen.queryByText('Inactive')).toBeNull()
  })

  it.each(['t-off', 't-draft', 't-old'])('marks a step whose tool is not turned on (%s)', (id) => {
    drawStep(id)
    expect(screen.getByText('Inactive')).toHaveAttribute('title', 'Not turned on in Tools. The agent does not use it until it is.')
  })

  it('marks a step whose tool is no longer listed as deleted', () => {
    drawStep('t-gone')
    expect(screen.getByText('Inactive')).toHaveAttribute('title', 'Deleted or no longer available. The agent does not use it.')
  })

  it('does not call a tool deleted before the tool list has loaded', () => {
    drawStep('t-gone', { list: undefined })
    expect(screen.queryByText('Inactive')).toBeNull()
  })

  it('leaves a step with no tool picked yet unmarked', () => {
    drawStep(undefined)
    expect(screen.getByText('Not configured')).toBeInTheDocument()
    expect(screen.queryByText('Inactive')).toBeNull()
  })
})

describe('the builder canvas hands its tool steps the tool list', () => {
  it('marks a tool step drawn on the canvas', () => {
    const noop = vi.fn()
    render(
      <ReactFlowProvider>
        <CanvasArea
          nodes={[
            { id: 'a', type: 'tool_call', position: { x: 0, y: 0 }, data: { toolId: 't-off', toolLabel: 'Close the ledger' } },
            { id: 'b', type: 'tool_call', position: { x: 300, y: 0 }, data: { toolId: 't-on', toolLabel: 'Open the ledger' } },
          ]}
          edges={[]}
          onNodesChange={noop}
          onEdgesChange={noop}
          onConnect={noop}
          onNodeClick={noop}
          onPaneClick={noop}
          onDrop={noop}
          onDragOver={noop}
          reactFlowWrapper={{ current: null }}
          setReactFlowInstance={noop}
          selectedNode={null}
          setSelectedNode={noop}
          onUpdateNode={noop}
          onDeleteNode={noop}
          tools={tools}
        />
      </ReactFlowProvider>,
    )
    const step = (label: string) => screen.getByText(label).closest('.react-flow__node') as HTMLElement
    expect(within(step('Close the ledger')).getByText('Inactive')).toBeInTheDocument()
    expect(within(step('Open the ledger')).queryByText('Inactive')).toBeNull()
  })

  it('is given the loaded tool list by the agent builder', () => {
    const source = readFileSync(join(__dirname, '../../../../pages/agent-builder.tsx'), 'utf8')
    const canvas = source.slice(source.indexOf('<CanvasArea'))
    expect(canvas.slice(0, canvas.indexOf('/>'))).toMatch(/tools=\{rawTools \? availableTools : undefined\}/)
  })
})
