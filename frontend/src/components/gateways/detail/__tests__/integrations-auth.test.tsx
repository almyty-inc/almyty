/**
 * Staging 2026-12-22: an organization-access MCP gateway's Integrations tab
 * said "Auth: Include Authorization: Bearer <jwt> header" and never named
 * OAuth, which is how MCP clients actually get in there. The line now says
 * what the gateway's access needs.
 */
import { describe, expect, it, vi } from 'vitest'
import { screen } from '@testing-library/react'

import { render } from '../../../../test/setup'
import { IntegrationsSection } from '../integrations-section'
import { mcpAuthKind } from '@/lib/gateway-connect'

vi.mock('@/lib/api', () => ({ gatewaysApi: { getSkills: vi.fn().mockResolvedValue('') } }))

const gateway = (extra: Record<string, unknown>) => ({ id: 'gw-1', name: 'Package Checks', type: 'mcp', endpoint: 'package-checks', ...extra })
const authLine = () => screen.getByTestId('mcp-auth-line')

describe('the Integrations tab says how an MCP client gets in', () => {
  it.each(['org', 'team', 'private'])('%s access: sign in with almyty over OAuth, no bearer text', (accessScope) => {
    render(<IntegrationsSection gatewayId="gw-1" gateway={gateway({ accessScope, authConfigs: [] })} orgSlug="northwind" />)
    expect(authLine()).toHaveTextContent(/sign in with almyty over OAuth/)
    expect(authLine()).toHaveTextContent(/paste the URL/)
    expect(authLine()).not.toHaveTextContent(/Bearer/)
    expect(authLine()).not.toHaveTextContent(/x-api-key/)
  })

  it('outside, protected by keys: the key header', () => {
    render(<IntegrationsSection gatewayId="gw-1" gateway={gateway({ accessScope: 'external_protected', authConfigs: [{ type: 'api_key', isActive: true }] })} orgSlug="northwind" />)
    expect(authLine()).toHaveTextContent('x-api-key: <your-key>')
    expect(authLine()).not.toHaveTextContent(/OAuth/)
  })

  it('outside and open: nothing to send', () => {
    render(<IntegrationsSection gatewayId="gw-1" gateway={gateway({ accessScope: 'external_open' })} orgSlug="northwind" />)
    expect(authLine()).toHaveTextContent(/Anyone with the URL/)
  })

  it('reads the kind from the access and the active methods', () => {
    expect(mcpAuthKind({ accessScope: 'org' })).toBe('oauth')
    expect(mcpAuthKind({ accessScope: 'external_protected', authConfigs: [{ type: 'company_signin' }] })).toBe('signin')
    expect(mcpAuthKind({ accessScope: 'external_protected', authConfigs: [{ type: 'api_key', isActive: false }] })).toBe('signin')
    expect(mcpAuthKind({ authConfigs: [{ type: 'api_key' }] })).toBe('key')
    expect(mcpAuthKind({})).toBe('oauth')
  })
})
