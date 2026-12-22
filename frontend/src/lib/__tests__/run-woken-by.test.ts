import { describe, expect, it } from 'vitest'

import { runListLine, runWokenBy } from '../run-input'

const wakeInput = (lines: string[]) => ({
  message: [
    'You are always on, and something woke you.',
    '',
    'What to keep doing:',
    'Triage new issues',
    '',
    'What happened since you last worked (oldest first):',
    ...lines,
    '',
    'Do what needs doing now.',
  ].join('\n'),
})

/** Every always-on run row read "You are always on, and something…"; the list now says what woke it. */
describe('what woke an always-on run', () => {
  it('prefers what the server kept', () => {
    expect(runWokenBy({ input: wakeInput([]), metadata: { wokenBy: 'Woken by the timer (every 60 minutes)' } })).toBe('Woken by the timer (every 60 minutes)')
  })

  it('reads an older run from the wake list in its input, skipping what was sent', () => {
    const input = wakeInput(['- 10:02 UTC, Webhook "GitHub": opened, "Refund never arrived"', '  What was sent: {"action":"opened"}', '- 10:05 UTC, the timer (every 60 minutes)'])
    expect(runWokenBy({ input })).toBe('Woken by Webhook "GitHub": opened, "Refund never arrived" (and 1 more)')
    expect(runWokenBy({ input: wakeInput(['- 09:00 UTC, your owner wrote: check issue 3']) })).toBe('Woken by your owner: check issue 3')
  })

  it('leaves any other run to its input', () => {
    expect(runWokenBy({ input: { message: 'Summarize the week' } })).toBeNull()
    expect(runListLine({ input: { message: 'Summarize the week' } })).toBe('Summarize the week')
    expect(runListLine({ input: wakeInput(['- 10:05 UTC, the timer (every 60 minutes)']) })).toBe('Woken by the timer (every 60 minutes)')
  })
})
