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

/**
 * A contract review's answer read "(a) ..., (b) ..., © obligation to notify
 * us" in the run view: Manrope's common ligatures draw "(c)" as a copyright
 * sign. The text has to reach the page as written, and the font must not
 * draw it otherwise.
 */
describe('text that has to stay as written', () => {
  it('keeps (c), (r), (tm), -> and quotes as the model wrote them', async () => {
    const written = 'Add: (a) a list, (b) notice, (c) an obligation to notify us. Marks: (r) (tm) -> -- "quoted" 1/2'
    const { container } = render(<AssistantMarkdown>{written}</AssistantMarkdown>)
    await screen.findByText(/an obligation to notify us/, undefined, { timeout: 8000 })
    expect(container.textContent).toBe(written)
    for (const replaced of ['©', '®', '™', '→', '–', '—', '“', '”', '½']) expect(container.textContent).not.toContain(replaced)
  }, 20000)

  it('the page font draws characters, not common ligatures', () => {
    const css = readFileSync(join(__dirname, '../../../index.css'), 'utf8')
    const body = /body\s*\{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(body).toMatch(/font-variant-ligatures:\s*no-common-ligatures/)
  })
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
