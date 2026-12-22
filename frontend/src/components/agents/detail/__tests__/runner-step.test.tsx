import { describe, it, expect } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { StepBody } from '../step-body'
import { RoleCostTable } from '../run-roles'
import { coldStartText, shellResultOf } from '../runner-step'

/**
 * A hosted-environment trial (2026-12-22): the run view did not say which
 * machine ran a command, and showed shell.exec's answer as one line of
 * escaped JSON. A step on a hosted machine says where it ran (and how long
 * the machine took to start), and a command's answer reads as output,
 * errors and exit code. The CLI's model spend has its own "Cost by role" line.
 */
const shellStep = (output: unknown, machine?: Record<string, unknown>) => ({
  type: 'tool_call',
  input: { tool: 'env.web-app.shell.exec', parameters: { command: 'npm test' } },
  output,
  timestamp: '2026-12-22T10:00:00.000Z',
  ...(machine ? { machine } : {}),
})

describe('a tool call on a hosted machine', () => {
  it('says which machine ran it and how long it took to start', () => {
    renderWithProviders(
      <StepBody step={shellStep({ stdout: 'ok', stderr: '', exitCode: 0 }, { environmentId: 'e1', environment: 'web-app', hostedRunnerId: 'h1', workspaceId: 'w1', coldStartMs: 65_000 }) as any} index={2} />,
    )
    expect(screen.getByTestId('run-step-2-machine')).toHaveTextContent('Ran on web-app')
    expect(screen.getByTestId('run-step-2-machine')).toHaveTextContent('Started in 1 min 5 s')
  })

  it('says nothing about a machine for a call that was not on one', () => {
    renderWithProviders(<StepBody step={shellStep({ found: 2 }) as any} index={1} />)
    expect(screen.queryByTestId('run-step-1-machine')).not.toBeInTheDocument()
  })

  it('shows a command\'s answer as output, errors and exit code, not escaped JSON', () => {
    renderWithProviders(<StepBody step={shellStep({ stdout: 'PASS  src/a.test.ts\n', stderr: 'npm warn deprecated x\n', exitCode: 1 }) as any} index={4} />)
    expect(screen.getByTestId('run-step-4-shell-exit')).toHaveTextContent('1')
    expect(screen.getByTestId('run-step-4-shell-stdout')).toHaveTextContent('PASS src/a.test.ts')
    expect(screen.getByTestId('run-step-4-shell-stderr')).toHaveTextContent('npm warn deprecated x')
    expect(screen.queryByText(/"stdout"/)).not.toBeInTheDocument()
  })

  it('reads the answer from JSON text too, and leaves other data alone', () => {
    expect(shellResultOf('{"stdout":"a","stderr":"","exitCode":0}')).toEqual({ stdout: 'a', stderr: '', exitCode: 0 })
    expect(shellResultOf({ found: 2 })).toBeNull()
    expect(shellResultOf('plain text')).toBeNull()
    expect(shellResultOf({ stdout: 'only a field called stdout' })).toBeNull()
  })

  it('writes a start time plainly', () => {
    expect(coldStartText(42_000)).toBe('42 s')
    expect(coldStartText(120_000)).toBe('2 min')
  })

  it('"Cost by role" has a line for the CLI\'s model calls on the machine', () => {
    const run: any = {
      totalCost: 0.12,
      costs: { USD: 0.12 },
      steps: [],
      metadata: {
        roleCosts: {
          main: { name: 'Main', purpose: 'main', kind: 'model', cost: 0.02, costs: { USD: 0.02 }, tokens: 500, calls: 1 },
          'machine:Claude Code': { name: 'Machine: Claude Code', purpose: 'machine', kind: 'model', cost: 0.1, costs: { USD: 0.1 }, tokens: 2200, calls: 2 },
        },
      },
    }
    renderWithProviders(<RoleCostTable run={run} />)
    const row = screen.getByTestId('role-cost-machine:Claude Code')
    expect(row).toHaveTextContent('Machine: Claude Code')
    expect(row).toHaveTextContent('Hosted machine')
  })
})
