/**
 * A draft made from one of the website's examples (`/start/<id>`): which of
 * the person's own connections it starts on, and what it still needs before
 * it can run as the example showed, with the cost of a typical run.
 *
 * Nothing here reaches anyone else's account: the models are picked among
 * the organization's own connections (the starter model included), and the
 * template itself carries words only (backend agent-templates.ts).
 */
import { firstUsableModel, type ProviderOption } from '@/components/model-picker'
import { effectivePrice, isFree } from '@/components/models/model-row'
import { isStarterConnection, starterDefault, type MaybeStarter, type StarterAllowance } from '@/lib/starter-model'
import type { AgentModels } from '@/types'
import type { ModelCard } from '@/types/models'

export type TemplateNeedKind = 'model' | 'second_provider' | 'source'

/** What GET /agents/templates says about a template; only the fields read here. */
export interface TemplateSummary {
  id: string
  name: string
  description?: string
  mode?: 'workflow' | 'autonomous'
  needs?: Array<{ kind: TemplateNeedKind; label: string }>
  typicalRun?: { modelCalls: number; inputTokens: number; outputTokens: number }
}

type Binding = { providerId: string; model: string }

type ProviderRow = ProviderOption & MaybeStarter & { configuration?: { model?: string }; allowedModels?: string[] }

function active(p: ProviderOption): boolean {
  if (p.status) return p.status === 'active'
  return p.isActive !== false
}

/**
 * The starter connection's one model, even before its first key check has
 * marked the card usable (that check runs on the first page load after
 * sign-up, often after this page).
 */
function starterBinding(providers: ProviderRow[], cards: ModelCard[]): Binding | undefined {
  const fromCards = starterDefault(providers, cards)
  if (fromCards) return fromCards
  if (providers.length === 0 || !providers.every(isStarterConnection)) return undefined
  const starter = providers.find((p) => active(p) && !p.starterAllowance?.exhausted)
  const model = starter?.configuration?.model ?? starter?.allowedModels?.[0]
  return starter && model ? { providerId: starter.id, model } : undefined
}

/**
 * The models a new draft of this template starts on, or undefined to leave
 * the choice to the person (no connection yet: the page then says so).
 *
 * - The starter model while it is the only connection, as for any new agent.
 * - Otherwise the first usable model of the organization's connections.
 * - A template that needs a second provider gets a panel of two models from
 *   two different vendors when there are two; with one vendor it starts on
 *   that one model, and the page says a second opinion still needs another.
 */
export function templateDraftModels(template: TemplateSummary, providers: ProviderOption[], cards: ModelCard[]): AgentModels | undefined {
  if (template.mode === 'workflow') return undefined
  const rows = providers as ProviderRow[]
  const first = starterBinding(rows, cards) ?? firstUsableModel(rows, cards)
  if (!first) return undefined
  const main = { key: 'main', name: 'Main', purpose: 'main' as const, kind: 'model' as const, ...first }

  if (needs(template, 'second_provider')) {
    const firstType = rows.find((p) => p.id === first.providerId)?.type
    const other = rows.filter((p) => p.type !== firstType && !isStarterConnection(p))
    const second = firstUsableModel(other, cards)
    if (second) {
      return {
        strategy: 'panel',
        roles: [
          main,
          { key: 'first_opinion', name: 'First opinion', purpose: 'panelist', kind: 'model', ...first },
          { key: 'second_opinion', name: 'Second opinion', purpose: 'panelist', kind: 'model', ...second },
        ],
      }
    }
  }
  return { strategy: 'single', roles: [main] }
}

export function needs(template: TemplateSummary | undefined, kind: TemplateNeedKind): boolean {
  return !!template?.needs?.some((n) => n.kind === kind)
}

/** One line of the draft's "before you run it" list. */
export interface NeedStatus {
  kind: TemplateNeedKind
  label: string
  met: boolean
  detail: string
}

const money = (usd: number) => (usd < 0.01 ? `less than $0.01` : `about $${usd.toFixed(2)}`)

/** A typical run's price on this card, or null when its price is unknown. */
export function typicalRunCost(template: TemplateSummary | undefined, card: ModelCard | undefined): number | null {
  const run = template?.typicalRun
  const price = card ? effectivePrice(card) : null
  if (!run || !price) return null
  if (isFree(price)) return 0
  return (run.modelCalls * (run.inputTokens * price.inPerMTok + run.outputTokens * price.outPerMTok)) / 1_000_000
}

function costSentence(template: TemplateSummary | undefined, card: ModelCard | undefined): string {
  const cost = typicalRunCost(template, card)
  if (cost === null) return 'Its price per token is not known, so the cost of a run is not shown.'
  if (cost === 0) return 'It costs nothing per token.'
  return `A typical run costs ${money(cost)}.`
}

/**
 * What the draft has and still needs, in plain sentences, with the cost of
 * a typical run on the model it is set to. Read live from the page's own
 * state, so it changes as the person picks a model or ticks a tool.
 */
export function templateNeeds(
  template: TemplateSummary,
  input: { models: AgentModels | null | undefined; toolIds: string[]; providers: ProviderOption[]; cards: ModelCard[] },
): NeedStatus[] {
  const rows = input.providers as ProviderRow[]
  const roles = (input.models?.roles ?? []).filter((r) => r.kind === 'model' && r.providerId)
  const main = roles.find((r) => r.purpose === 'main')
  const providerOf = (id?: string) => rows.find((p) => p.id === id)
  const cardOf = (providerId?: string, model?: string) =>
    input.cards.find((c) => c.providerId === providerId && c.vendorModelId === model)
  const out: NeedStatus[] = []

  for (const need of template.needs ?? []) {
    if (need.kind === 'model') {
      const provider = providerOf(main?.providerId)
      if (!main || !provider) {
        out.push({
          ...need,
          met: false,
          detail: rows.some(active)
            ? 'Pick a model under Work mode before you run it.'
            : 'No model is connected yet. Connect a provider in Models before you run it.',
        })
        continue
      }
      const card = cardOf(main.providerId, main.model)
      const modelName = card?.name ?? main.model ?? 'its default model'
      if (isStarterConnection(provider)) {
        const allowance = provider.starterAllowance as StarterAllowance | null | undefined
        if (allowance?.exhausted) {
          out.push({ ...need, met: false, detail: `The free starter allowance of $${allowance.allowanceUsd.toFixed(2)} is used up. Connect your own provider in Models to keep going.` })
          continue
        }
        const left = allowance ? ` $${allowance.remainingUsd.toFixed(2)} of your free $${allowance.allowanceUsd.toFixed(2)} is left.` : ''
        out.push({ ...need, met: true, detail: `Runs on the free starter model, ${modelName}.${left} ${costSentence(template, card)} It comes out of the free allowance.` })
        continue
      }
      out.push({ ...need, met: true, detail: `Runs on ${modelName} from your ${provider.name} connection, billed by that provider. ${costSentence(template, card)}` })
      continue
    }

    if (need.kind === 'second_provider') {
      const panelists = roles.filter((r) => r.purpose === 'panelist')
      const vendors = new Set(panelists.map((r) => providerOf(r.providerId)?.type).filter(Boolean))
      const met = input.models?.strategy === 'panel' && vendors.size >= 2
      out.push({
        ...need,
        met,
        detail: met
          ? `Two models from different providers give their opinion: ${panelists.map((r) => cardOf(r.providerId, r.model)?.name ?? r.model).join(' and ')}. Each run costs both.`
          : 'A second opinion needs a model from a second provider, connected in Models with your own account and paid at that provider\'s price. Until then this draft asks one model, which is not two independent opinions.',
      })
      continue
    }

    out.push({
      ...need,
      met: input.toolIds.length > 0,
      detail: input.toolIds.length > 0
        ? 'Answers from the tools you ticked under Capabilities.'
        : 'Connect your own source under APIs (your help center\'s API, for example), then tick its tools under Capabilities. Nothing from the example\'s source is copied.',
    })
  }
  return out
}
