/**
 * Staging 2026-12-22: the always-on timer's "Every" field went from 60 to
 * 56 while the page was scrolled with the mouse over it. A number field
 * never changes on the wheel: the wheel takes its focus away.
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import { Input } from '../input'

describe('Input and the mouse wheel', () => {
  it('a focused number field loses focus on the wheel, so the wheel cannot step it', () => {
    const onWheel = vi.fn()
    render(<Input aria-label="Every" type="number" defaultValue={60} onWheel={onWheel} />)
    const field = screen.getByLabelText('Every') as HTMLInputElement
    field.focus()
    expect(document.activeElement).toBe(field)
    fireEvent.wheel(field, { deltaY: 100 })
    expect(document.activeElement).not.toBe(field)
    expect(field.value).toBe('60')
    // A caller's own handler still runs.
    expect(onWheel).toHaveBeenCalledTimes(1)
  })

  it('leaves a text field focused', () => {
    render(<Input aria-label="Name" />)
    const field = screen.getByLabelText('Name')
    field.focus()
    fireEvent.wheel(field, { deltaY: 100 })
    expect(document.activeElement).toBe(field)
  })
})
