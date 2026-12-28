/**
 * A run says where it came from, in the list and when opened: "Started
 * from: OpenCode (OpenAI-compatible)", "almyty chat". Runs from a coding
 * harness or the chat CLI were indistinguishable from dashboard runs.
 * Its cost reads alike in the header, its steps and Cost by role.
 */
import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent, within } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { RunsTab } from '../runs-tab'
import type { AgentRun } from '@/types'
import { runStartedFrom } from '@/lib/run-source'
import { runListLine } from '@/lib/run-input'

vi.mock('@/lib/api', () => ({ promotedSkillsApi: { promote: vi.fn() } }))
vi.mock('@/store/app', () => ({ useNotifications: () => ({ success: vi.fn(), error: vi.fn() }) }))

function run(overrides: Partial<AgentRun>): AgentRun {
  return {
    id: 'run-1',
    agentId: 'agent-1',
    organizationId: 'org-1',
    mode: 'autonomous',
    status: 'completed',
    thread: [],
    workingMemory: {},
    steps: [],
    currentStep: 2,
    maxSteps: 20,
    totalCost: 0.0157,
    totalTokens: 4900,
    executionTime: 4200,
    createdAt: '2026-12-20T10:00:00Z',
    updatedAt: '2026-12-20T10:00:05Z',
    ...overrides,
  }
}

const OPENCODE_RUN = run({
  input: { message: 'What changed in v2?' } as any,
  metadata: {
    source: 'openai_compat',
    client: { name: 'OpenCode', userAgent: 'opencode/1.0.120' },
    clientSystem: 'dropped',
    question: 'What changed in v2?',
    roleCosts: { main: { name: 'Main', purpose: 'main', cost: 0.0157, tokens: 4900, calls: 2 } },
  },
  steps: [
    { type: 'llm_call', timestamp: '2026-12-20T10:00:01Z', cost: 0.0042, output: { content: 'looking' } },
    { type: 'llm_call', timestamp: '2026-12-20T10:00:02Z', cost: 0.0115, output: { content: 'v2 adds X' } },
  ],
})

describe('where a run came from', () => {
  it('shows the client and the protocol in the list and in the opened run', () => {
    renderWithProviders(<RunsTab runs={[OPENCODE_RUN]} />)
    expect(screen.getByTestId('run-row-from-run-1')).toHaveTextContent('From OpenCode (OpenAI-compatible)')

    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const from = screen.getByTestId('run-started-from')
    expect(from).toHaveTextContent('Started from: OpenCode (OpenAI-compatible)')
    expect(from).toHaveAttribute('title', 'opencode/1.0.120')
    // The input is the question, not the harness's system prompt.
    expect(screen.getByTestId('run-input-text')).toHaveTextContent(/^What changed in v2\?$/)
  })

  it('reads the cost the same way in the header, the steps and cost by role', () => {
    renderWithProviders(<RunsTab runs={[OPENCODE_RUN]} />)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    expect(screen.getByTestId('opened-run-facts')).toHaveTextContent('Cost$0.016')
    expect(screen.getByTestId('run-step-0')).toHaveTextContent('$0.004')
    expect(screen.getByTestId('run-step-1')).toHaveTextContent('$0.012')
    // Cost by role sits closed under the steps; opened, its total reads the same.
    fireEvent.click(within(screen.getByTestId('role-costs-section')).getByRole('button', { name: /Cost by role/ }))
    expect(within(screen.getByTestId('role-cost-main')).getAllByRole('cell').pop()).toHaveTextContent('$0.016')
  })

  it('says nothing for a run that does not say', () => {
    renderWithProviders(<RunsTab runs={[run({})]} />)
    expect(screen.queryByTestId('run-row-from-run-1')).not.toBeInTheDocument()
  })
})

describe('runStartedFrom', () => {
  it.each([
    [{ source: 'try_it' }, 'Try it'],
    [{ source: 'manual' }, 'Dashboard'],
    [{ source: 'chat_cli' }, 'almyty chat'],
    [{ source: 'acp', client: { name: 'VS Code', id: 'vscode-acp-client' } }, 'VS Code (ACP)'],
    [{ source: 'acp', client: { name: 'Zed', id: 'zed' } }, 'Zed (ACP)'],
    [{ source: 'acp' }, 'Editor (ACP)'],
    [{ source: 'anthropic_messages', client: { name: 'Claude Code' } }, 'Claude Code (Anthropic-compatible)'],
    [{ source: 'openai_compat' }, 'OpenAI-compatible API'],
    [{ source: 'mcp' }, 'MCP'],
    [{ source: 'a2a' }, 'A2A'],
    [{ source: 'web_chat' }, 'Web chat'],
    [{ source: 'slack' }, 'Slack'],
    [{ triggerType: 'scheduled' }, 'Schedule'],
    [{ triggerType: 'always_on', wokenBy: 'Woken by the timer' }, 'Always on'],
    [{ source: 'some_new_surface' }, 'Some new surface'],
  ])('%j reads %s', (metadata, label) => {
    expect(runStartedFrom({ metadata })).toBe(label)
  })

  it('names a run another run started, and is null when nothing says', () => {
    expect(runStartedFrom({ parentRunId: 'run-0' })).toBe('Another run')
    expect(runStartedFrom({})).toBeNull()
  })
})

describe('runListLine for a compat conversation', () => {
  it('shows the last question, not the transcript', () => {
    expect(
      runListLine({ input: { message: '[user]\nhi\n\n[assistant]\nhello\n\n[user]\nand v2?' }, metadata: { question: 'and v2?' } }),
    ).toBe('and v2?')
  })
})
