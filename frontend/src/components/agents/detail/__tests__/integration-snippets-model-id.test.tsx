/**
 * The agent page's Integration snippet names the agent the way /v1/models
 * lists it (readableModelId on the server): agent:<org-slug>/<agent-slug>.
 * It said agent:<agent-slug>, which resolves too but is not an id the
 * models list shows, so a harness configured from the list and one copied
 * from the page disagreed.
 */
import { describe, it, expect, vi } from 'vitest'
import { screen } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { IntegrationSnippets } from '../integration-snippets'
import type { Agent } from '@/types'

let org: any = { id: 'org-1', name: 'Northwind AI', slug: 'northwind-ai' }
vi.mock('@/store/organization', () => ({
  useOrganizationStore: (selector?: (s: any) => unknown) => {
    const state = { currentOrganization: org }
    return selector ? selector(state) : state
  },
}))

const agent = { id: 'a1', name: 'Open Coder v2' } as Agent

describe('the Integration snippet', () => {
  it('uses the model id /v1/models lists', () => {
    renderWithProviders(<IntegrationSnippets agent={agent} />)
    const text = document.body.textContent ?? ''
    expect(text).toContain('"model":"agent:northwind-ai/open-coder-v2"')
    expect(text).not.toContain('"model":"agent:open-coder-v2"')
    expect(screen.getAllByText(/open-coder-v2/).length).toBeGreaterThan(0)
  })

  it('uses agent:<agent-slug> for an organization without a slug, as /v1/models does', () => {
    org = { id: 'org-1', name: 'Northwind AI' }
    renderWithProviders(<IntegrationSnippets agent={agent} />)
    expect(document.body.textContent).toContain('"model":"agent:open-coder-v2"')
  })
})
