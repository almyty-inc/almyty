import { describe, it, expect, vi, beforeEach } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'

import { render } from '../../../test/setup'
import { BuildPanel, signingNeedsSentence } from '../build-panel'
import { agentChannelsApi as agentAppsApi, formatBytes, isBuildable } from '@/lib/agent-channels'
import { credentialsApi } from '@/lib/api'

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api')
  return {
    ...actual,
    credentialsApi: { getAll: vi.fn().mockResolvedValue({ data: [] }), create: vi.fn() },
  }
})

vi.mock('@/lib/agent-channels', async () => {
  const actual = await vi.importActual<typeof import('@/lib/agent-channels')>('@/lib/agent-channels')
  return {
    ...actual,
    agentChannelsApi: {
      platforms: vi.fn(),
      builds: vi.fn(),
      requestBuild: vi.fn(),
      downloadUrl: vi.fn(),
      capabilities: vi.fn(),
    },
  }
})

const channel = { id: 'channel-1', type: 'tui' as const }

const macPlatform = {
  id: 'macos-arm64',
  label: 'macOS (Apple silicon)',
  extension: 'zip',
  unsignedConsequence: 'macOS refuses to open it.',
  signing: {
    kind: 'apple' as const,
    needs: ['a Developer ID Application certificate (.p12) with its password'],
    note: 'Stored in your credential vault.',
  },
}

const linuxPlatform = {
  id: 'linux-x64',
  label: 'Linux (x64)',
  extension: 'AppImage',
  unsignedConsequence: 'Runs normally.',
  signing: null,
}

describe('formatBytes', () => {
  it('reads an artifact size in the units a person expects', () => {
    // The API returns bigint as a string, which Number() must handle.
    expect(formatBytes('65115890')).toBe('65.1 MB')
    expect(formatBytes('4200')).toBe('4 kB')
  })

  it('says nothing rather than "0 MB" when there is no artifact', () => {
    expect(formatBytes(null)).toBe('')
    expect(formatBytes('0')).toBe('')
  })
})

describe('isBuildable', () => {
  it('is true only for targets that compile to a file', () => {
    expect(isBuildable('tui')).toBe(true)
    expect(isBuildable('desktop')).toBe(true)
    // A web app is served and Slack is someone else's client.
    expect(isBuildable('web')).toBe(false)
    expect(isBuildable('slack')).toBe(false)
  })
})

describe('BuildPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(agentAppsApi.platforms as any).mockResolvedValue([macPlatform, linuxPlatform])
    ;(agentAppsApi.builds as any).mockResolvedValue([])
    ;(agentAppsApi.capabilities as any).mockResolvedValue({
      canBuild: true,
      buildReason: null,
      signing: [{ kind: 'apple', ready: true, reason: null }],
    })
    ;(credentialsApi.getAll as any).mockResolvedValue({
      data: [
        { id: 'cred-1', name: 'Developer ID', type: 'code_signing' },
        { id: 'cred-2', name: 'An API key', type: 'api_key' },
      ],
    })
  })

  describe('what this deployment can do', () => {
    it('says a host cannot build before anyone presses Build', async () => {
      // The alternative is finding out from a failed build.
      ;(agentAppsApi.capabilities as any).mockResolvedValue({
        canBuild: false,
        buildReason: 'This deployment cannot build tui because bun is not installed.',
        signing: [],
      })
      render(<BuildPanel agentId="agent-1" channel={channel} />)

      expect(await screen.findByText(/bun is not installed/)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Build/ })).toBeDisabled()
    })

    it('says a host can build but not sign, which is a different problem', async () => {
      ;(agentAppsApi.capabilities as any).mockResolvedValue({
        canBuild: true,
        buildReason: null,
        signing: [
          { kind: 'apple', ready: false, reason: 'rcodesign is not installed on the build host.' },
        ],
      })
      render(<BuildPanel agentId="agent-1" channel={channel} onSigningCredentialChange={vi.fn()} />)

      fireEvent.click(await screen.findByLabelText('Build for'))
      fireEvent.click(await screen.findByText('macOS (Apple silicon)'))

      expect(await screen.findByText(/rcodesign is not installed/)).toBeInTheDocument()
      // Still buildable: an unsigned artifact is a real artifact.
      expect(screen.getByRole('button', { name: /Build/ })).toBeEnabled()
    })

    it('does not offer a certificate the deployment could not use', async () => {
      ;(agentAppsApi.capabilities as any).mockResolvedValue({
        canBuild: true,
        buildReason: null,
        signing: [{ kind: 'apple', ready: false, reason: 'rcodesign is not installed.' }],
      })
      render(<BuildPanel agentId="agent-1" channel={channel} onSigningCredentialChange={vi.fn()} />)

      fireEvent.click(await screen.findByLabelText('Build for'))
      fireEvent.click(await screen.findByText('macOS (Apple silicon)'))
      await screen.findByText(/rcodesign is not installed/)

      expect(screen.queryByLabelText('Sign with')).toBeNull()
    })

    it('says nothing when the host can do everything', async () => {
      render(<BuildPanel agentId="agent-1" channel={channel} />)
      await screen.findByRole('button', { name: /Build/ })

      expect(screen.queryByText(/not installed/)).toBeNull()
      expect(screen.getByRole('button', { name: /Build/ })).toBeDisabled() // no platform yet
    })
  })

  describe('signing', () => {
    const selectMac = async () => {
      fireEvent.click(await screen.findByLabelText('Build for'))
      fireEvent.click(await screen.findByText('macOS (Apple silicon)'))
    }

    it('offers only code-signing credentials, not every credential', async () => {
      render(<BuildPanel agentId="agent-1" channel={channel} onSigningCredentialChange={vi.fn()} />)
      await selectMac()

      fireEvent.click(await screen.findByLabelText('Sign with'))
      expect(await screen.findByText('Developer ID')).toBeInTheDocument()
      expect(screen.queryByText('An API key')).toBeNull()
    })

    it('stops warning about an unsigned build once a certificate is chosen', async () => {
      render(
        <BuildPanel
          agentId="agent-1" channel={channel}
          signingCredentialId="cred-1"
          onSigningCredentialChange={vi.fn()}
        />,
      )
      await selectMac()

      expect(screen.queryByText(/refuses to open it/)).toBeNull()
    })

    it('warns again when the certificate is cleared', async () => {
      render(
        <BuildPanel agentId="agent-1" channel={channel} signingCredentialId="" onSigningCredentialChange={vi.fn()} />,
      )
      await selectMac()

      expect(await screen.findByText(/refuses to open it/)).toBeInTheDocument()
    })

    it('reports the certificate the operator picked', async () => {
      const onChange = vi.fn()
      render(<BuildPanel agentId="agent-1" channel={channel} onSigningCredentialChange={onChange} />)
      await selectMac()

      fireEvent.click(await screen.findByLabelText('Sign with'))
      fireEvent.click(await screen.findByText('Developer ID'))

      await waitFor(() => expect(onChange).toHaveBeenCalledWith('cred-1'))
    })

    it('reports an empty choice as unsigned rather than as a credential id', async () => {
      const onChange = vi.fn()
      render(
        <BuildPanel
          agentId="agent-1" channel={channel}
          signingCredentialId="cred-1"
          onSigningCredentialChange={onChange}
        />,
      )
      await selectMac()

      fireEvent.click(await screen.findByLabelText('Sign with'))
      fireEvent.click(await screen.findByText('Nothing, ship it unsigned'))

      await waitFor(() => expect(onChange).toHaveBeenCalledWith(''))
    })

    it('does not ask about signing for a platform that needs none', async () => {
      render(<BuildPanel agentId="agent-1" channel={channel} onSigningCredentialChange={vi.fn()} />)
      fireEvent.click(await screen.findByLabelText('Build for'))
      fireEvent.click(await screen.findByText('Linux (x64)'))

      expect(screen.queryByLabelText('Sign with')).toBeNull()
    })

    it('does not ask about signing before a platform is chosen', async () => {
      render(<BuildPanel agentId="agent-1" channel={channel} onSigningCredentialChange={vi.fn()} />)
      await screen.findByRole('button', { name: /Build/ })

      expect(screen.queryByLabelText('Sign with')).toBeNull()
    })
  })

  it('will not start a build until a platform is chosen', async () => {
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByRole('button', { name: /Build/ })).toBeDisabled()
  })

  it('warns what an unsigned artifact does before the build, not after', async () => {
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    fireEvent.click(await screen.findByLabelText('Build for'))
    fireEvent.click(await screen.findByText('macOS (Apple silicon)'))

    // The moment to learn this is before sending out the link.
    expect(await screen.findByText(/refuses to open it/)).toBeInTheDocument()
    expect(screen.getByText(/Developer ID Application certificate/)).toBeInTheDocument()
  })

  it('says nothing alarming for a platform that needs no signature', async () => {
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    fireEvent.click(await screen.findByLabelText('Build for'))
    fireEvent.click(await screen.findByText('Linux (x64)'))
    expect(screen.queryByText(/refuses to open it/)).toBeNull()
  })

  it('starts a build for the chosen platform', async () => {
    ;(agentAppsApi.requestBuild as any).mockResolvedValue({ id: 'b-1' })
    render(<BuildPanel agentId="agent-1" channel={channel} />)

    fireEvent.click(await screen.findByLabelText('Build for'))
    fireEvent.click(await screen.findByText('Linux (x64)'))
    fireEvent.click(screen.getByRole('button', { name: /Build/ }))

    await waitFor(() =>
      expect(agentAppsApi.requestBuild).toHaveBeenCalledWith('agent-1', 'channel-1', {
        platform: 'linux-x64',
      }),
    )
  })

  it('offers a download only once a build has succeeded', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'linux-x64',
        status: 'running',
        version: null,
        signed: false,
        artifactBytes: null,
        checksum: null,
        error: null,
        createdAt: '',
        finishedAt: null,
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText('Building')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
  })

  it('fetches the link at click time, because it is short lived', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'macos-arm64',
        status: 'succeeded',
        version: '1.0.0',
        signed: false,
        artifactBytes: '65115890',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    ;(agentAppsApi.downloadUrl as any).mockResolvedValue('https://example.test/artifact')
    const open = vi.fn()
    vi.stubGlobal('open', open)

    render(<BuildPanel agentId="agent-1" channel={channel} />)

    // Not requested while merely rendering the list.
    expect(agentAppsApi.downloadUrl).not.toHaveBeenCalled()

    fireEvent.click(await screen.findByRole('button', { name: /Download/ }))
    await waitFor(() =>
      expect(agentAppsApi.downloadUrl).toHaveBeenCalledWith('agent-1', 'channel-1', 'b-1'),
    )
    await waitFor(() => expect(open).toHaveBeenCalledWith(
      'https://example.test/artifact',
      '_blank',
      'noopener',
    ))
  })

  it('names the platform a build was made for rather than its id', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'macos-arm64',
        status: 'succeeded',
        version: '1.0.0',
        signed: false,
        artifactBytes: '100',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText(/macOS \(Apple silicon\)/)).toBeInTheDocument()
  })

  it('falls back to the id for a platform no longer offered', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'solaris-sparc',
        status: 'succeeded',
        version: null,
        signed: true,
        artifactBytes: '100',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText('solaris-sparc')).toBeInTheDocument()
  })

  it('marks an unsigned artifact as such in the list', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'macos-arm64',
        status: 'succeeded',
        version: null,
        signed: false,
        artifactBytes: '65115890',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText('Unsigned')).toBeInTheDocument()
    expect(screen.getByText('65.1 MB')).toBeInTheDocument()
  })

  it('tells the operator what to pass on to whoever gets the file', async () => {
    // Shipping unsigned is a choice. What is not acceptable is handing
    // someone a download that refuses to open with no explanation.
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'macos-arm64',
        status: 'succeeded',
        version: '1.0.0',
        signed: false,
        signingNote: null,
        handoff: {
          summary: 'macOS refuses to run this on download.',
          command: 'xattr -d com.apple.quarantine ./Acme',
          commandNote: 'Clearing the quarantine flag.',
        },
        artifactBytes: '100',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)

    expect(await screen.findByText(/refuses to run this on download/)).toBeInTheDocument()
    expect(screen.getByText('xattr -d com.apple.quarantine ./Acme')).toBeInTheDocument()
    expect(screen.getByText(/Clearing the quarantine flag/)).toBeInTheDocument()
  })

  it('does not show a command when the platform has none', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'linux-x64',
        status: 'succeeded',
        version: null,
        signed: false,
        signingNote: null,
        handoff: { summary: 'Nothing to do.', command: null, commandNote: null },
        artifactBytes: '100',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)

    expect(await screen.findByText('Nothing to do.')).toBeInTheDocument()
    expect(screen.queryByText(/xattr/)).toBeNull()
  })

  it('says why a working build is unsigned, not only that it is', async () => {
    // "Unsigned" alone leaves the operator with nothing to act on.
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'macos-arm64',
        status: 'succeeded',
        version: '1.0.0',
        signed: false,
        signingNote: 'No signing certificate is selected for this distribution.',
        handoff: null,
        artifactBytes: '100',
        checksum: 'abc',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText(/No signing certificate is selected/)).toBeInTheDocument()
    // Still downloadable: the artifact works, it just warns on open.
    expect(screen.getByRole('button', { name: /Download/ })).toBeInTheDocument()
  })

  it('does not add a signing note to a build that failed outright', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-1',
        target: 'tui',
        platform: 'macos-arm64',
        status: 'failed',
        version: null,
        signed: false,
        signingNote: 'No signing certificate is selected for this distribution.',
        artifactBytes: null,
        checksum: null,
        error: 'bun exited with code 1.',
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText(/bun exited/)).toBeInTheDocument()
    expect(screen.queryByText(/No signing certificate/)).toBeNull()
  })

  it('shows why a build failed rather than only that it did', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-2',
        target: 'tui',
        platform: 'linux-x64',
        status: 'failed',
        version: null,
        signed: false,
        artifactBytes: null,
        checksum: null,
        error: 'bun is not installed on the build host.',
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    expect(await screen.findByText(/bun is not installed/)).toBeInTheDocument()
  })

  it('does not list builds belonging to a different target', async () => {
    ;(agentAppsApi.builds as any).mockResolvedValue([
      {
        id: 'b-3',
        target: 'desktop',
        platform: 'linux-x64',
        status: 'succeeded',
        version: null,
        signed: true,
        artifactBytes: '100',
        checksum: 'x',
        error: null,
        createdAt: '',
        finishedAt: '',
        artifactExpiresAt: null,
      },
    ])
    render(<BuildPanel agentId="agent-1" channel={channel} />)
    await screen.findByRole('button', { name: /Build/ })
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
  })
})

describe('signingNeedsSentence', () => {
  it('reads as one sentence with the two Apple items', () => {
    // It said "add A Developer ID ... and An App Store Connect API key,
    // for notarisation to your credentials."
    expect(
      signingNeedsSentence([
        'a Developer ID Application certificate (.p12) with its password',
        'an App Store Connect API key for notarisation',
      ]),
    ).toBe(
      'To sign it, add a Developer ID Application certificate (.p12) with its password, and an App Store Connect API key for notarisation, to your credentials.',
    )
  })

  it('needs no commas for one item, and nothing for none', () => {
    expect(signingNeedsSentence(['a code-signing certificate (.pfx) and its password'])).toBe(
      'To sign it, add a code-signing certificate (.pfx) and its password to your credentials.',
    )
    expect(signingNeedsSentence([])).toBe('')
  })
})
