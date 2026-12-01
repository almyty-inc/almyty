import { describe, expect, it } from 'vitest'

import { addCosts, costsOf, costsTitle, formatCost, formatCosts, formatSpend } from '../format'
import { formatModelPrice, PRICING_SOURCE_LABELS } from '../models-api'
import { spentForBudget } from '@/components/analytics/budgets-tab'
import { configFromFields, profileFieldErrors } from '@/components/llm-providers/schema'

/**
 * Money in more than one currency. A provider bills in its own currency
 * (Hetzner and Privatemode EUR, Infomaniak CHF) and nothing converts it, so
 * every amount reads in its own currency and two currencies are never one
 * number.
 */
describe('an amount reads in its own currency', () => {
  it('formats EUR and CHF with their own signs', () => {
    expect(formatCost(2.5, { currency: 'EUR' })).toBe('€2.50')
    expect(formatCost(2.5, { currency: 'CHF' })).toMatch(/^CHF\s?2\.50$/)
    expect(formatCost(0.001, { currency: 'EUR' })).toBe('<€0.01')
    expect(formatCost(2.5)).toBe('$2.50')
  })

  it('shows spend in several currencies side by side, never summed', () => {
    expect(formatSpend(1.2, { EUR: 0.4 })).toBe('$1.20 + €0.40')
    expect(formatSpend(0, { EUR: 0.4 })).toBe('€0.40')
    expect(formatSpend(120, { CHF: 40 }, { cents: true })).toMatch(/^\$1\.20 \+ CHF\s?0\.40$/)
    expect(formatSpend(0, {}, { empty: '$0.00' })).toBe('$0.00')
  })

  it('shows a step, a role or a run from its costs map, each currency in its own', () => {
    expect(formatCosts({ USD: 0.4, EUR: 1.2 })).toBe('$0.40 + €1.20')
    expect(formatCosts({ EUR: 0.02 }, 0)).toBe('€0.02')
    // A record from before it had a map shows its dollars.
    expect(formatCosts(undefined, 0.5)).toBe('$0.50')
    expect(formatCosts({}, 0)).toBe('--')
    expect(costsTitle({ EUR: 0.0012 })).toBe('€0.0012')
    expect(costsOf({ cost: 0, costs: { EUR: 0.3 } })).toEqual({ EUR: 0.3 })
    expect(addCosts({ EUR: 0.1 }, { EUR: 0.2, USD: 1 })).toEqual({ EUR: 0.3, USD: 1 })
  })

  it('prices a model card in the currency its price is in', () => {
    expect(formatModelPrice({ inPerMTok: 0.1, outPerMTok: 0.4, currency: 'EUR' })).toBe('€0.1 in / €0.4 out')
    expect(formatModelPrice({ inPerMTok: 3, outPerMTok: 15, currency: 'USD' })).toBe('$3.00 in / $15.00 out')
    expect(PRICING_SOURCE_LABELS.vendor_list).toBe("Provider's price list")
  })
})

describe('a budget counts spend in its own currency', () => {
  const summaries = {
    month: {
      totalCents: 300,
      otherCurrencyCents: { EUR: 150 },
      byAgent: [{ agentId: 'a1', spentCents: 100, runCount: 1, otherCurrencyCents: { EUR: 90 } }],
    },
  }

  it('reads the USD figure for a USD budget and the EUR one for a EUR budget', () => {
    expect(spentForBudget({ agentId: null, periodType: 'month', currency: 'USD' }, summaries)).toBe(300)
    expect(spentForBudget({ agentId: null, periodType: 'month', currency: 'EUR' }, summaries)).toBe(150)
    expect(spentForBudget({ agentId: 'a1', periodType: 'month', currency: 'EUR' }, summaries)).toBe(90)
    expect(spentForBudget({ agentId: null, periodType: 'month', currency: 'CHF' }, summaries)).toBe(0)
  })
})

describe('the fields a provider profile asks for', () => {
  it('nests dotted paths into the configuration and leaves blanks out', () => {
    expect(configFromFields({ 'infomaniak.productId': ' 104857 ', 'exoscale.zone': '', apiUrl: 'http://privatemode-proxy:8080/v1' })).toEqual({
      infomaniak: { productId: '104857' },
      apiUrl: 'http://privatemode-proxy:8080/v1',
    })
  })

  it('says which required ones are empty', () => {
    const fields = [
      { path: 'infomaniak.productId', label: 'AI product ID', required: true },
      { path: 'exoscale.zone', label: 'Zone', required: false },
    ]
    expect(profileFieldErrors(fields as any, {})).toEqual({ 'infomaniak.productId': 'Add the ai product id.' })
    expect(profileFieldErrors(fields as any, { 'infomaniak.productId': '7' })).toEqual({})
  })
})
