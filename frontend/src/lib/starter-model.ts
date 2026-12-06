/**
 * The starter connection: a model almyty pays for, with a free allowance,
 * so a new organization can run an agent before it connects a provider of
 * its own (docs/models.md, "Starter model"). The backend marks the row
 * `starter: true` and puts the allowance on it.
 */
import { firstUsableModel, type ProviderOption } from '@/components/model-picker'
import type { ModelCard } from '@/types/models'

export interface StarterAllowance {
  allowanceUsd: number
  spentUsd: number
  remainingUsd: number
  exhausted: boolean
}

export type MaybeStarter = { starter?: boolean; starterAllowance?: StarterAllowance | null }

export function isStarterConnection(provider: unknown): boolean {
  return !!(provider as MaybeStarter | null | undefined)?.starter
}

/** "$0.73 of $1.00 left", or that it is used up. */
export function allowanceText(allowance: StarterAllowance): string {
  const money = (n: number) => `$${n.toFixed(2)}`
  if (allowance.exhausted) return `Your free ${money(allowance.allowanceUsd)} is used up`
  return `${money(allowance.remainingUsd)} of ${money(allowance.allowanceUsd)} left`
}

/**
 * The model a new agent starts on when the organization has no connection
 * of its own: the starter's model, while its allowance lasts. Undefined
 * when the organization has connected a provider (the person chooses), or
 * the starter cannot be used now.
 */
export function starterDefault(providers: ProviderOption[], cards: ModelCard[]): { providerId: string; model: string } | undefined {
  if (providers.length === 0 || !providers.every(isStarterConnection)) return undefined
  const usable = providers.filter((p) => !(p as MaybeStarter).starterAllowance?.exhausted)
  return firstUsableModel(usable, cards)
}
