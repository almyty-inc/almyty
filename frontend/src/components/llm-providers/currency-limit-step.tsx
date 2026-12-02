import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { organizationsApi } from '@/lib/api'
import { getApiErrorMessage } from '@/lib/api-error'
import { parseAmount } from '@/lib/currency-limits'
import type { OrganizationAgentDefaults } from '@/types'

/**
 * Asked on connect, inline: a provider whose models are priced in a
 * currency the organization has no default per-run limit for. Nothing is
 * converted, so an agent uses such a model only once there is a limit in
 * that currency. The limit starts at 1.00, is editable, and is saved to the
 * organization's agent defaults, so agents work right away.
 */
export function CurrencyLimitStep({
  providerName,
  currencies,
  organizationId,
  agentDefaults,
  canManage,
  onDone,
}: {
  providerName: string
  currencies: string[]
  organizationId: string
  agentDefaults: OrganizationAgentDefaults | null | undefined
  canManage: boolean
  /** Called once the limits are saved, or skipped. `saved` is the new defaults when they were saved. */
  onDone: (saved?: OrganizationAgentDefaults) => void
}) {
  const [amounts, setAmounts] = useState<Record<string, string>>(() =>
    Object.fromEntries(currencies.map((c) => [c, '1.00'])),
  )
  const [problem, setProblem] = useState<string | null>(null)
  const list = currencies.join(' and ')

  const save = useMutation({
    mutationFn: (next: OrganizationAgentDefaults) => organizationsApi.update(organizationId, { agentDefaults: next }),
    onSuccess: (_res, next) => onDone(next),
    onError: (err: any) => setProblem(getApiErrorMessage(err, 'The limit was not saved. Please try again.')),
  })

  const submit = () => {
    const perRun: Record<string, number> = { ...(agentDefaults?.maxCostPerRunByCurrency ?? {}) }
    for (const currency of currencies) {
      const amount = parseAmount(amounts[currency] ?? '')
      if (amount === null || amount <= 0) {
        setProblem(`Enter a limit in ${currency} above zero, or skip for now.`)
        return
      }
      perRun[currency] = amount
    }
    setProblem(null)
    save.mutate({ ...(agentDefaults ?? {}), maxCostPerRunByCurrency: perRun })
  }

  return (
    <div className="space-y-5" data-testid="currency-limit-step">
      <div className="space-y-1">
        <h2 className="text-base font-semibold">
          {providerName} prices its models in {list}
        </h2>
        <p className="text-sm text-muted-foreground">
          Agents need a per-run spending limit in {list} before they use them. Nothing is converted between currencies.
        </p>
      </div>

      {!canManage ? (
        <>
          <p className="text-sm">
            Ask an owner or admin to add a {list} limit under Settings, Agent defaults. Until then agents can't use these models.
          </p>
          <Button onClick={() => onDone()}>Continue</Button>
        </>
      ) : (
        <>
          {currencies.map((currency) => (
            <div key={currency} className="space-y-1.5" data-testid={`currency-limit-${currency}`}>
              <Label htmlFor={`limit-per-run-${currency}`}>Default limit per run ({currency})</Label>
              <Input
                id={`limit-per-run-${currency}`}
                inputMode="decimal"
                className="w-40"
                value={amounts[currency]}
                onChange={(e) => setAmounts((current) => ({ ...current, [currency]: e.target.value }))}
              />
              <p className="text-xs text-muted-foreground">
                Every agent may spend up to this much in {currency} per run. Change it any time under Settings, Agent defaults.
              </p>
            </div>
          ))}
          {problem && (
            <p className="text-sm text-destructive" role="alert">
              {problem}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button onClick={submit} disabled={save.isPending}>
              {save.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Save limit and continue
            </Button>
            <Button variant="outline" onClick={() => onDone()} disabled={save.isPending}>
              Skip for now
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">If you skip, agents using these models are refused until there is a {list} limit.</p>
        </>
      )}
    </div>
  )
}
