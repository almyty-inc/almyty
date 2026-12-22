/**
 * Explorers only get tools that read (backend read-only-run.ts): read-class
 * tools, a runner's reporting methods and its shell limited to read
 * commands. A coding agent whose explorers could read with none of its
 * tools has them report nothing while the run still pays for them, so the
 * Work mode card says so before it is saved.
 */
import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { WorkModeSection } from '../work-mode-section'
import { explorersWithoutReadTools } from '../agent-models'
import type { AgentModels } from '@/types/agent-models'

vi.mock('../slot-model-chooser', () => ({ SlotModelChooser: () => null }))

const eep: AgentModels = {
  strategy: 'explore_extract_patch',
  roles: [
    { key: 'main', name: 'Main', purpose: 'main', kind: 'model' },
    { key: 'explorer_1', name: 'Explorer 1', purpose: 'explorer', kind: 'model' },
    { key: 'summariser', name: 'Brief', purpose: 'summariser', kind: 'model' },
    { key: 'checker', name: 'Checker', purpose: 'checker', kind: 'model' },
  ],
}
const shell = { sideEffect: 'write', runnerConfig: { method: 'shell.exec' } }
const createPr = { sideEffect: 'write' }
const getIssue = { sideEffect: 'read' }

describe('explorers with nothing to read with', () => {
  it('is said on the Work mode card', () => {
    renderWithProviders(<WorkModeSection models={eep} onChange={() => {}} availableAgents={[]} agentTools={[createPr]} />)
    expect(screen.getByTestId('explorers-no-read-tools')).toHaveTextContent(/explorers have no tools they can read with/)
  })

  it('is not said when a shell or a read tool is there, or before the tools are known', () => {
    const { rerender } = renderWithProviders(<WorkModeSection models={eep} onChange={() => {}} availableAgents={[]} agentTools={[shell]} />)
    expect(screen.queryByTestId('explorers-no-read-tools')).toBeNull()
    rerender(<WorkModeSection models={eep} onChange={() => {}} availableAgents={[]} agentTools={[createPr, getIssue]} />)
    expect(screen.queryByTestId('explorers-no-read-tools')).toBeNull()
    rerender(<WorkModeSection models={eep} onChange={() => {}} availableAgents={[]} />)
    expect(screen.queryByTestId('explorers-no-read-tools')).toBeNull()
  })

  it('only applies to a work mode with explorers', () => {
    expect(explorersWithoutReadTools(eep, [])).toMatch(/explorers have no tools/)
    expect(explorersWithoutReadTools({ strategy: 'cascade', roles: eep.roles }, [])).toBeNull()
    expect(explorersWithoutReadTools({ ...eep, roles: eep.roles.filter((r) => r.purpose !== 'explorer') }, [])).toBeNull()
    expect(explorersWithoutReadTools(eep, [{ runnerConfig: { method: 'process.spawn' } }])).toMatch(/explorers have no tools/)
  })
})
