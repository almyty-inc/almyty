/**
 * A memory's text is the column that gets the room: it wraps to two lines
 * instead of cutting after the first word, and the tags stay compact (two
 * chips and "+N") so they cannot take the row's width.
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

import { MemoryTable } from '../memory-table'

const long = 'The user prefers a weekly digest on Saturday mornings with the open deals, the stale ones and who owns each of them.'

describe('MemoryTable row layout', () => {
  it('lets the content column take the width and wrap to two lines', () => {
    render(<MemoryTable items={[{ id: 'm1', content: long, tags: ['crm'] }]} onDelete={vi.fn()} />)
    const preview = screen.getByTestId('memory-preview')
    expect(preview).toHaveTextContent(long)
    expect(preview).toHaveClass('line-clamp-2', 'whitespace-normal', 'break-words')
    expect(preview).not.toHaveClass('truncate')
    const cell = preview.closest('td')!
    expect(cell).toHaveClass('w-full', 'min-w-[14rem]')
    expect(cell).not.toHaveClass('truncate')
  })

  it('shows two tags and a count of the rest, listing all on hover', () => {
    const tags = ['crm', 'deals', 'weekly', 'saturday', 'digest']
    render(<MemoryTable items={[{ id: 'm1', content: long, tags }]} onDelete={vi.fn()} />)
    const chips = screen.getByTestId('memory-tags')
    expect(chips).toHaveTextContent('crm')
    expect(chips).toHaveTextContent('deals')
    expect(chips).not.toHaveTextContent('weekly')
    expect(chips).toHaveTextContent('+3')
    expect(chips).toHaveAttribute('title', tags.join(', '))
  })
})
