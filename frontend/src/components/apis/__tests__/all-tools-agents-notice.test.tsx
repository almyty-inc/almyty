/**
 * Making tools on an API silently gave them to every agent with that API's
 * "All tools" (an issue-triage agent got a new write tool nobody chose for
 * it). Where tools are made on an API, the page now names those agents.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { screen, within } from '@testing-library/react'
import { readFileSync } from 'fs'
import { join } from 'path'

import { renderWithProviders } from '@/test/setup'
import { AllToolsAgentsNotice } from '../all-tools-agents-notice'

const listWithAllToolsOf = vi.fn()
vi.mock('@/lib/api', () => ({ agentsApi: { listWithAllToolsOf: (id: string) => listWithAllToolsOf(id) } }))

describe('the notice where tools are made on an API', () => {
  beforeEach(() => listWithAllToolsOf.mockReset())

  it('names the agents that have "All tools" of the API, each linked', async () => {
    listWithAllToolsOf.mockResolvedValue([{ id: 'ag-1', name: 'Issue triage' }, { id: 'ag-2', name: 'Release notes' }])
    renderWithProviders(<AllToolsAgentsNotice apiId="api-1" />)
    const notice = await screen.findByTestId('all-tools-agents-notice')
    expect(listWithAllToolsOf).toHaveBeenCalledWith('api-1')
    expect(notice).toHaveTextContent('New tools on this API are also available to: Issue triage, Release notes. They have "All tools" of this API.')
    expect(within(notice).getByRole('link', { name: 'Issue triage' })).toHaveAttribute('href', '/agents/ag-1')
  })

  it('says nothing when no agent has all its tools, or no API is chosen', async () => {
    listWithAllToolsOf.mockResolvedValue([])
    renderWithProviders(<AllToolsAgentsNotice apiId="api-1" />)
    await vi.waitFor(() => expect(listWithAllToolsOf).toHaveBeenCalled())
    expect(screen.queryByTestId('all-tools-agents-notice')).toBeNull()
    listWithAllToolsOf.mockClear()
    renderWithProviders(<AllToolsAgentsNotice apiId="none" />)
    expect(listWithAllToolsOf).not.toHaveBeenCalled()
  })

  it('is shown wherever tools are made on an API', () => {
    const read = (p: string) => readFileSync(join(__dirname, '..', '..', p), 'utf8')
    expect(read('apis/detail/overview-tab.tsx')).toMatch(/<AllToolsAgentsNotice apiId=\{api\.id\} \/>/)
    expect(read('apis/detail/operations-tab.tsx')).toMatch(/<AllToolsAgentsNotice apiId=\{apiId\} \/>/)
    const form = read('tools/tool-form.tsx')
    expect(form).toMatch(/\{linkedApi && <AllToolsAgentsNotice apiId=\{selectedApiId\} \/>\}/)
    expect(form).toMatch(/<AllToolsAgentsNotice apiId=\{sdkApiId\} \/>/)
  })
})
