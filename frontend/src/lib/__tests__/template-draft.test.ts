import { describe, it, expect } from 'vitest'

import { templateDraftModels, templateNeeds, typicalRunCost, type TemplateSummary } from '../template-draft'
import type { ModelCard } from '@/types/models'

const ASK: TemplateSummary = {
  id: 'ask-me-first',
  name: 'Ask me first',
  mode: 'autonomous',
  needs: [{ kind: 'model', label: 'A model' }],
  typicalRun: { modelCalls: 1, inputTokens: 2_000, outputTokens: 300 },
}
const OPINION: TemplateSummary = {
  id: 'get-another-opinion',
  name: 'Get another opinion',
  mode: 'autonomous',
  needs: [
    { kind: 'model', label: 'A model' },
    { kind: 'second_provider', label: 'A second model from another provider' },
  ],
  typicalRun: { modelCalls: 3, inputTokens: 2_500, outputTokens: 500 },
}
const PRODUCT: TemplateSummary = {
  id: 'let-someone-else-use-it',
  name: 'Product questions',
  mode: 'autonomous',
  needs: [
    { kind: 'model', label: 'A model' },
    { kind: 'source', label: 'Your own source' },
  ],
}

function card(providerId: string, vendorModelId: string, over: Partial<ModelCard> = {}): ModelCard {
  return {
    id: `${providerId}-${vendorModelId}`,
    providerId,
    vendorModelId,
    name: vendorModelId,
    selectable: true,
    status: 'active',
    capabilities: { chat: true },
    pricing: { inPerMTok: 1, outPerMTok: 5 },
    pricingOverride: null,
    ...over,
  } as unknown as ModelCard
}

const starter = {
  id: 'p-starter',
  name: 'almyty starter',
  type: 'anthropic',
  status: 'active',
  starter: true,
  configuration: { model: 'claude-haiku-5-5' },
  starterAllowance: { allowanceUsd: 1, spentUsd: 0.13, remainingUsd: 0.87, exhausted: false },
}
const anthropic = { id: 'p-anth', name: 'Anthropic', type: 'anthropic', status: 'active' }
const mistral = { id: 'p-mis', name: 'Mistral', type: 'mistral', status: 'active' }

describe('templateDraftModels: the draft starts on the person\'s own connections', () => {
  it('a new account starts on the starter model, even before its card was checked', () => {
    const models = templateDraftModels(ASK, [starter], [])
    expect(models).toEqual({
      strategy: 'single',
      roles: [{ key: 'main', name: 'Main', purpose: 'main', kind: 'model', providerId: 'p-starter', model: 'claude-haiku-5-5' }],
    })
  })

  it('no connection at all: nothing is chosen (the page says what is missing)', () => {
    expect(templateDraftModels(ASK, [], [])).toBeUndefined()
  })

  it('a second opinion with two vendors is a panel of one model from each', () => {
    const models = templateDraftModels(OPINION, [anthropic, mistral], [card('p-anth', 'claude-sonnet'), card('p-mis', 'mistral-large')])!
    expect(models.strategy).toBe('panel')
    expect(models.roles.filter((r) => r.purpose === 'panelist').map((r) => r.providerId)).toEqual(['p-anth', 'p-mis'])
  })

  it('a second opinion with one vendor stays one model, never two roles on the same model', () => {
    const models = templateDraftModels(OPINION, [starter], [])!
    expect(models.strategy).toBe('single')
    expect(models.roles).toHaveLength(1)
  })
})

describe('templateNeeds: what is missing, and the cost, before the first run', () => {
  it('on the starter model: met, with the allowance left and the typical run cost', () => {
    const models = templateDraftModels(ASK, [starter], [card('p-starter', 'claude-haiku-5-5', { name: 'Claude Haiku 5.5' })])
    const [line] = templateNeeds(ASK, { models, toolIds: [], providers: [starter], cards: [card('p-starter', 'claude-haiku-5-5', { name: 'Claude Haiku 5.5' })] })
    expect(line.met).toBe(true)
    expect(line.detail).toContain('free starter model, Claude Haiku 5.5')
    expect(line.detail).toContain('$0.87 of your free $1.00 is left')
    expect(line.detail).toMatch(/A typical run costs (about \$|less than \$0\.01)/)
  })

  it('a used-up starter allowance is missing, and says to connect a provider', () => {
    const spent = { ...starter, starterAllowance: { allowanceUsd: 1, spentUsd: 1, remainingUsd: 0, exhausted: true } }
    const models = { strategy: 'single' as const, roles: [{ key: 'main', name: 'Main', purpose: 'main' as const, kind: 'model' as const, providerId: 'p-starter', model: 'claude-haiku-5-5' }] }
    const [line] = templateNeeds(ASK, { models, toolIds: [], providers: [spent], cards: [] })
    expect(line.met).toBe(false)
    expect(line.detail).toMatch(/used up\. Connect your own provider/)
  })

  it('no connection: missing, pointing at Models', () => {
    const [line] = templateNeeds(ASK, { models: undefined, toolIds: [], providers: [], cards: [] })
    expect(line).toMatchObject({ met: false })
    expect(line.detail).toMatch(/No model is connected yet/)
  })

  it('own connection: billed by that provider, with the price of a typical run', () => {
    const models = templateDraftModels(ASK, [anthropic], [card('p-anth', 'claude-sonnet')])
    const [line] = templateNeeds(ASK, { models, toolIds: [], providers: [anthropic], cards: [card('p-anth', 'claude-sonnet')] })
    expect(line.detail).toContain('from your Anthropic connection, billed by that provider')
    // 2000 in at $1 + 300 out at $5 per million: $0.0035
    expect(line.detail).toContain('less than $0.01')
  })

  it('second opinion with one vendor: missing, and says it is one model, not two independent opinions', () => {
    const models = templateDraftModels(OPINION, [starter], [])
    const lines = templateNeeds(OPINION, { models, toolIds: [], providers: [starter], cards: [] })
    const second = lines.find((l) => l.kind === 'second_provider')!
    expect(second.met).toBe(false)
    expect(second.detail).toMatch(/not two independent opinions/)
  })

  it('product questions without a source: missing until a tool is ticked', () => {
    const models = templateDraftModels(PRODUCT, [anthropic], [card('p-anth', 'claude-sonnet')])
    const input = { models, providers: [anthropic], cards: [card('p-anth', 'claude-sonnet')] }
    expect(templateNeeds(PRODUCT, { ...input, toolIds: [] }).find((l) => l.kind === 'source')!.met).toBe(false)
    expect(templateNeeds(PRODUCT, { ...input, toolIds: ['t1'] }).find((l) => l.kind === 'source')!.met).toBe(true)
  })

  it('typicalRunCost: calls x tokens x price; unknown price is null, never a made-up $0', () => {
    expect(typicalRunCost(OPINION, card('p', 'm', { pricing: { inPerMTok: 2, outPerMTok: 10 } }))).toBeCloseTo((3 * (2500 * 2 + 500 * 10)) / 1e6)
    expect(typicalRunCost(OPINION, card('p', 'm', { pricing: null }))).toBeNull()
  })
})
