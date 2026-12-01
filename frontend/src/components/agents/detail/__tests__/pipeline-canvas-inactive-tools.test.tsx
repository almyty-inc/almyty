/**
 * The agent detail page draws a workflow read-only. A tool step whose tool
 * is turned off, not turned on yet, or deleted is marked there with the same
 * Inactive badge and words as on the builder's canvas, once the tool list
 * has loaded.
 */
import React from 'react'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe, it, expect } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { ReactFlowProvider } from '@xyflow/react'

import { PipelineCanvas } from '../pipeline-canvas'

const tools = [
  { id: 't-on', name: 'ledger_open', status: 'active' },
  { id: 't-off', name: 'ledger_close', status: 'inactive' },
  { id: 't-draft', name: 'ledger_audit', status: 'draft' },
]

const nodes = [
  { id: 'a', type: 'tool_call', position: { x: 0, y: 0 }, data: { toolId: 't-on', toolLabel: 'Open the ledger' } },
  { id: 'b', type: 'tool_call', position: { x: 300, y: 0 }, data: { toolId: 't-off', toolLabel: 'Close the ledger' } },
  { id: 'c', type: 'tool_call', position: { x: 600, y: 0 }, data: { toolId: 't-draft', toolLabel: 'Audit the ledger' } },
  { id: 'd', type: 'tool_call', position: { x: 900, y: 0 }, data: { toolId: 't-gone', toolLabel: 'Export the ledger' } },
]

function draw(list: typeof tools | undefined) {
  return render(
    <ReactFlowProvider>
      <PipelineCanvas flowNodes={nodes as any} flowEdges={[]} tools={list} />
    </ReactFlowProvider>,
  )
}

const step = (label: string) => screen.getByText(label).closest('.react-flow__node') as HTMLElement

describe('the read-only pipeline canvas on the agent detail page', () => {
  it('leaves a step with an active tool unmarked', () => {
    draw(tools)
    expect(within(step('Open the ledger')).queryByText('Inactive')).toBeNull()
  })

  it('marks a step whose tool is turned off', () => {
    draw(tools)
    expect(within(step('Close the ledger')).getByText('Inactive')).toHaveAttribute(
      'title',
      'Not turned on in Tools. The agent does not use it until it is.',
    )
  })

  it('marks a step whose tool is not turned on yet (draft)', () => {
    draw(tools)
    expect(within(step('Audit the ledger')).getByText('Inactive')).toHaveAttribute(
      'title',
      'Not turned on in Tools. The agent does not use it until it is.',
    )
  })

  it('marks a step whose tool is no longer listed as deleted', () => {
    draw(tools)
    expect(within(step('Export the ledger')).getByText('Inactive')).toHaveAttribute(
      'title',
      'Deleted or no longer available. The agent does not use it.',
    )
  })

  it('marks nothing while the tool list has not loaded', () => {
    draw(undefined)
    expect(screen.getByText('Export the ledger')).toBeInTheDocument()
    expect(screen.queryByText('Inactive')).toBeNull()
  })
})

describe('the agent detail page hands its pipeline canvas the tool list', () => {
  const source = readFileSync(join(__dirname, '../../../../pages/agent-detail.tsx'), 'utf8')

  it('passes the loaded tools to PipelineCanvas, undefined until loaded', () => {
    const canvas = source.slice(source.indexOf('<PipelineCanvas'))
    expect(canvas.slice(0, canvas.indexOf('/>'))).toMatch(/tools=\{rawTools \? availableTools : undefined\}/)
  })

  it('loads them with the builder query, under the invalidated tools prefix', () => {
    expect(source).toMatch(/queryKey: \['tools', orgId, 'all'\]/)
    expect(source).toMatch(/toolsApi\.getAll\(orgId\)/)
  })
})
