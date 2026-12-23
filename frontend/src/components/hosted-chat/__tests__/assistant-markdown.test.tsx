import { describe, it, expect } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import { render, screen } from '@testing-library/react'

import { AssistantMarkdown, closeOpenMarkdown, withoutMarks } from '../assistant-markdown'

/**
 * Try it showed an answer's markdown as text: "**Conflicts**", "- 10:00 ...".
 * It is rendered now, the same way the hosted chat renders it.
 */
describe('AssistantMarkdown', () => {
  it('renders headings in bold and lists as lists, and drops raw HTML', async () => {
    const { container } = render(<AssistantMarkdown>{'**Conflicts**\n\n- 10:00 Investor call\n- 10:30 Dentist\n\n<img src=x onerror=alert(1)>'}</AssistantMarkdown>)

    expect((await screen.findByText('Conflicts', undefined, { timeout: 8000 })).tagName).toBe('STRONG')
    expect(container.querySelectorAll('li')).toHaveLength(2)
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).not.toContain('**')
  }, 20000)

  it("is what an agent's Try it shows its answer with", () => {
    const source = readFileSync(join(__dirname, '../../agents/detail/overview-tab.tsx'), 'utf8')
    expect(source).toMatch(/<AssistantMarkdown>\{testOutput\}<\/AssistantMarkdown>/)
  })
})

/**
 * Filmed on staging: while an answer streamed in, "**Saturday" showed with
 * its stars until the closing pair arrived, and the first words showed as
 * raw markdown while the renderer loaded.
 */
describe('an answer still streaming in', () => {
  it('closes the marks it has opened for now', () => {
    expect(closeOpenMarkdown('Your class is on **Satur')).toBe('Your class is on **Satur**')
    expect(closeOpenMarkdown('Your class is on **Saturday** at 10')).toBe('Your class is on **Saturday** at 10')
    expect(closeOpenMarkdown('Your class is on **')).toBe('Your class is on')
    expect(closeOpenMarkdown('Your class is on *')).toBe('Your class is on ')
    expect(closeOpenMarkdown('Run `npm in')).toBe('Run `npm in`')
    expect(closeOpenMarkdown('```js\nconst a = 1')).toBe('```js\nconst a = 1\n```')
    expect(closeOpenMarkdown('```js\nconst a = 1\n```\n\nDone with **this')).toBe('```js\nconst a = 1\n```\n\nDone with **this**')
  })

  it('renders a half-arrived bold word in bold, without its stars', async () => {
    const { container } = render(<AssistantMarkdown streaming>{'Your class is on **Satur'}</AssistantMarkdown>)
    expect((await screen.findByText('Satur', undefined, { timeout: 8000 })).tagName).toBe('STRONG')
    expect(container.textContent).not.toContain('*')
  }, 20000)

  it('shows the text without its marks while the renderer loads', () => {
    expect(withoutMarks('**Saturday** at `10:00`\n## Plan')).toBe('Saturday at 10:00\nPlan')
  })

  it('is how the hosted chat renders a reply that is still streaming, and both Try it and the chat load the renderer on send', () => {
    const chat = readFileSync(join(__dirname, '../../../pages/hosted-chat.tsx'), 'utf8')
    expect(chat).toMatch(/<AssistantMarkdown streaming=\{!!message\.streaming\}>/)
    expect(chat).toContain('preloadMarkdown()')
    const tryIt = readFileSync(join(__dirname, '../../agents/detail/overview-tab.tsx'), 'utf8')
    expect(tryIt).toContain('preloadMarkdown()')
  })
})
