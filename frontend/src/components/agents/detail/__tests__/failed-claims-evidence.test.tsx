/**
 * Staging film 2026-12-23: the "Errors found" card showed one passage of
 * KB-150 twice, with JSON leaking into both:
 *   Evidence: excerpt":"Return any grinder…
 *   Evidence: KB-150 "excerpt": "…"
 * Evidence is cleaned before it is shown, and the same passage is shown once.
 */
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'

import { FailedClaims, distinctEvidence, failedClaims, parseEvidence } from '../failed-claims'

const QUOTE = 'Return any grinder within 30 days of delivery for a full refund, even if you have used it.'
const FILM_A = `excerpt":"Return any grinder…`
const FILM_B = `KB-150 "excerpt": "${QUOTE}"`

describe('parseEvidence', () => {
  it('strips leaked JSON keys, quotes and braces', () => {
    expect(parseEvidence(FILM_A)).toEqual({ quote: 'Return any grinder…' })
    expect(parseEvidence(`"excerpt": "${QUOTE}"}`)).toEqual({ quote: QUOTE })
  })

  it('takes a leading source id apart', () => {
    expect(parseEvidence(FILM_B)).toEqual({ quote: QUOTE, source: 'KB-150' })
  })

  it('reads JSON, and keeps a source the backend stored apart', () => {
    expect(parseEvidence(JSON.stringify({ source: 'KB-150', excerpt: QUOTE }))).toEqual({ quote: QUOTE, source: 'KB-150' })
    expect(parseEvidence(QUOTE, 'KB-150')).toEqual({ quote: QUOTE, source: 'KB-150' })
  })

  it('leaves plain prose alone', () => {
    expect(parseEvidence('COVID-19   cases rose in May.')).toEqual({ quote: 'COVID-19 cases rose in May.' })
  })
})

describe('distinctEvidence', () => {
  it('shows the two film strings as one passage, with its source, and no JSON', () => {
    expect(distinctEvidence([FILM_A, FILM_B])).toEqual([`KB-150: ${QUOTE}`])
    expect(distinctEvidence([FILM_B, FILM_A])).toEqual([`KB-150: ${QUOTE}`])
  })

  it('treats the same quote with its source stored apart as the same', () => {
    expect(distinctEvidence([{ evidence: QUOTE, source: 'KB-150' }, FILM_A, { evidence: `excerpt":"${QUOTE}` }])).toEqual([`KB-150: ${QUOTE}`])
  })

  it('keeps passages that say something else', () => {
    expect(distinctEvidence([FILM_B, 'Return labels are free in the UK, the EU and the US.'])).toHaveLength(2)
  })
})

describe('FailedClaims', () => {
  it('renders the evidence once and without JSON fragments', () => {
    const claim = '2. Customer pays nothing for the return – Yes'
    const failures = [
      { rule: 'r', checker: 'Amazon', claim, evidence: FILM_A },
      { rule: 'r', checker: 'Mistral', claim, evidence: FILM_B },
    ]
    expect(failedClaims(failures)[0].evidence).toHaveLength(1)
    render(<FailedClaims failures={failures} checkers={[]} notes={[]} />)
    const items = screen.getByTestId('verify-claim-evidence').querySelectorAll('li')
    expect(items).toHaveLength(1)
    expect(items[0].textContent).toBe(`Evidence: KB-150: ${QUOTE}`)
    expect(items[0].textContent).not.toMatch(/excerpt|[{}]/)
  })
})
