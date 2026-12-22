import { describe, it, expect } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'

import { renderWithProviders } from '@/test/setup'
import { StepBody } from '../step-body'
import { base64FileOf, byteSize, toolDetailOf, toolSearchHitsOf } from '../tool-result-view'

/**
 * Filming an always-on agent that triages GitHub issues: its tool search
 * steps showed the raw JSON of the matches, and reading a file through
 * GitHub's contents API showed the base64 `content` blob. The run view
 * now lists the tools found, a tool's details, and a file's decoded text
 * (a binary file by name and size). The recorded output is unchanged.
 */
const b64 = (s: string) => btoa(String.fromCharCode(...new TextEncoder().encode(s)))

const searchStep = (output: unknown) => ({
  type: 'tool_call',
  input: { tool: 'search_tools', parameters: { query: 'comment on an issue' } },
  output,
  timestamp: '2026-12-22T10:00:00.000Z',
})

const SEARCH = {
  tools: [
    { name: 'github_issues_create_comment', title: 'Create an issue comment', summary: 'Adds a comment to an issue.', sideEffect: 'write', score: 0.91 },
    { name: 'github_issues_get', summary: 'Gets an issue.', sideEffect: 'read', score: 0.5 },
  ],
  total: 7,
}

const README = '# almyty\n\nRun `npm ci` first.\n'
const fileStep = (output: unknown) => ({
  type: 'tool_call',
  input: { tool: 'github_repos_get_content', parameters: { owner: 'o', repo: 'r', path: 'README.md' } },
  output,
  timestamp: '2026-12-22T10:00:00.000Z',
})
// GitHub wraps the base64 at 60 columns.
const githubContent = (text: string) => b64(text).replace(/(.{60})/g, '$1\n')

describe('a tool search step', () => {
  it('lists the tools found by title and name, not JSON', () => {
    renderWithProviders(<StepBody step={searchStep(SEARCH) as any} index={3} />)
    const list = screen.getByTestId('run-step-3-search')
    expect(list).toHaveTextContent('Found 2 tools of 7')
    expect(list).toHaveTextContent('Create an issue comment')
    expect(list).toHaveTextContent('github_issues_create_comment')
    expect(list).toHaveTextContent('github_issues_get')
    expect(list).toHaveTextContent('Adds a comment to an issue.')
    expect(list).not.toHaveTextContent('score')
    expect(screen.queryByTestId('run-step-3-output')).not.toBeInTheDocument()
  })

  it('reads the matches from JSON text too, and says when there are none', () => {
    expect(toolSearchHitsOf(searchStep(JSON.stringify(SEARCH)))?.hits.map((h) => h.name)).toEqual(['github_issues_create_comment', 'github_issues_get'])
    renderWithProviders(<StepBody step={searchStep({ tools: [], total: 0 }) as any} index={1} />)
    expect(screen.getByTestId('run-step-1-search')).toHaveTextContent('No matching tools')
  })

  it('leaves another tool with a `tools` answer alone', () => {
    expect(toolSearchHitsOf({ input: { tool: 'list_things' }, output: SEARCH })).toBeNull()
  })
})

describe('a get_tool step', () => {
  it('shows the tool, what it does and the arguments it takes', () => {
    const step = {
      type: 'tool_call',
      input: { tool: 'get_tool', parameters: { name: 'github_issues_create_comment' } },
      output: {
        name: 'github_issues_create_comment',
        title: 'Create an issue comment',
        description: 'Adds a comment to an issue.',
        sideEffect: 'write',
        inputSchema: { type: 'object', properties: { owner: {}, repo: {}, issue_number: {}, body: {} }, required: ['owner', 'repo', 'issue_number', 'body'] },
        signature: 'function createComment(...)',
      },
      timestamp: '2026-12-22T10:00:00.000Z',
    }
    expect(toolDetailOf(step)?.args.map((a) => a.name)).toEqual(['owner', 'repo', 'issue_number', 'body'])
    renderWithProviders(<StepBody step={step as any} index={2} />)
    const detail = screen.getByTestId('run-step-2-tool-detail')
    expect(detail).toHaveTextContent('Create an issue comment')
    expect(detail).toHaveTextContent('Takes owner (required), repo (required), issue_number (required), body (required)')
    expect(detail).not.toHaveTextContent('function createComment')
  })
})

describe('a base64 file from an API', () => {
  it('shows a text file decoded, in a code block', () => {
    renderWithProviders(
      <StepBody step={fileStep({ type: 'file', name: 'README.md', path: 'README.md', size: README.length, encoding: 'base64', content: githubContent(README) }) as any} index={5} />,
    )
    expect(screen.getByTestId('run-step-5-file')).toHaveTextContent('README.md')
    expect(screen.getByTestId('run-step-5-file-text')).toHaveTextContent('Run `npm ci` first.')
    expect(screen.getByTestId('run-step-5-file')).not.toHaveTextContent(b64(README).slice(0, 20))
  })

  it('folds a long file until "Show all"', () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n')
    renderWithProviders(<StepBody step={fileStep({ name: 'a.txt', path: 'src/a.txt', size: long.length, encoding: 'base64', content: githubContent(long) }) as any} index={6} />)
    const toggle = screen.getByRole('button', { name: 'Show all' })
    fireEvent.click(toggle)
    expect(screen.getByRole('button', { name: 'Show less' })).toBeInTheDocument()
    expect(screen.getByTestId('run-step-6-file-text')).toHaveTextContent('line 40')
  })

  it('shows a binary file by name and size only', () => {
    const png = btoa(String.fromCharCode(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d))
    renderWithProviders(<StepBody step={fileStep({ name: 'logo.png', path: 'images/logo.png', size: 2048, encoding: 'base64', content: png }) as any} index={7} />)
    const file = screen.getByTestId('run-step-7-file')
    expect(file).toHaveTextContent('images/logo.png')
    expect(file).toHaveTextContent('2.0 KB')
    expect(file).toHaveTextContent('binary file, not shown')
    expect(screen.queryByTestId('run-step-7-file-text')).not.toBeInTheDocument()
  })

  it('finds the file under `data` and in JSON text; anything else is not a file', () => {
    expect(base64FileOf({ data: { name: 'a', encoding: 'base64', content: b64('hi') } })?.text).toBe('hi')
    expect(base64FileOf(JSON.stringify({ name: 'a', encoding: 'base64', content: b64('hi') }))?.text).toBe('hi')
    expect(base64FileOf({ content: 'aGk=' })).toBeNull()
    expect(base64FileOf({ encoding: 'base64', content: '***not base64***' })).toBeNull()
    expect(byteSize(812)).toBe('812 B')
  })

  it('keeps the recorded output under Raw data unchanged', () => {
    const output = { name: 'README.md', encoding: 'base64', content: b64(README) }
    const step = fileStep(output)
    renderWithProviders(<StepBody step={step as any} index={8} />)
    expect(step.output).toBe(output)
    expect(output.content).toBe(b64(README))
  })
})
