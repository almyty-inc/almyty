import React, { useState } from 'react'
import { ShieldCheck } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Disclosure } from '@/components/ui/disclosure'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { pluralized } from '@/lib/utils'
import { useOrganizationStore } from '@/store/organization'

/**
 * An agent's run limits: one plain line up front, the fields under
 * Advanced.
 *
 * Every run already has limits without anyone typing a number: the
 * server's defaults (DEFAULT_RUN_LIMITS in backend run-limits.ts), lowered
 * by whatever the organization set. The line says what they are ("Stops
 * after 50 steps, $1 or 15 minutes"), so most people never open the
 * fields. A value in them may be higher or lower than the default; the
 * resolver takes the smallest value across the operator's environment
 * ceiling, the organization, the agent and the run, so an agent can go
 * above the default but never past its organization's or deployment's
 * limit. An empty field means "inherit", which is why nothing is
 * pre-filled with a number that would silently become this agent's own
 * cap.
 */

export interface RunLimitsConfig {
  maxSteps?: number | null
  maxTokens?: number | null
  /** In the organization's currency. */
  maxCostCents?: number | null
  /** Caps in other currencies, cents of each ({ EUR: 80 }). */
  maxCostCentsByCurrency?: Record<string, number> | null
  maxDurationMs?: number | null
  maxToolCalls?: number | null
  truncationPolicy?: 'drop_oldest' | 'summarise' | 'fail'
  toolErrorRetries?: number | null
  toolErrorFeedback?: 'full' | 'summarised' | 'suppressed'
}

/**
 * What the server applies when nobody set a limit. Mirrors
 * DEFAULT_RUN_LIMITS in backend/src/modules/agents/run-limits.ts; a test
 * reads that file so the two cannot drift.
 */
export const DEFAULT_RUN_LIMITS = {
  maxSteps: 50,
  maxCostCents: 100,
  maxDurationMs: 15 * 60 * 1000,
} as const

export interface RunLimitsSectionProps {
  value: RunLimitsConfig
  onChange: (next: RunLimitsConfig) => void
  /**
   * Ceilings already in force above this agent (the organization's
   * defaults), shown as the inherited value so "empty" is legible.
   */
  inherited?: {
    maxSteps?: number
    maxCostCents?: number
    maxDurationMs?: number
    maxTokens?: number
  }
}

const numberOrNull = (raw: string): number | null => {
  const value = Number(raw)
  return raw.trim() === '' || !Number.isFinite(value) || value <= 0 ? null : Math.floor(value)
}

const dollarsToCents = (raw: string): number | null => {
  const value = Number(raw)
  return raw.trim() === '' || !Number.isFinite(value) || value <= 0 ? null : Math.round(value * 100)
}

/** Cents as the cap reads: "$1", "€0.50", "CHF 2". */
export const formatDollars = (cents: number, currency = 'USD') => {
  let symbol = `${currency} `
  try {
    symbol = new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(0).replace(/[\d.,\s]/g, '') || `${currency} `
  } catch {
    // An unknown code reads as its letters.
  }
  return cents % 100 === 0 ? `${symbol}${cents / 100}` : `${symbol}${(cents / 100).toFixed(2)}`
}

export const formatDuration = (ms: number) => {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return pluralized(seconds, 'second')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60 || minutes % 60 !== 0) return pluralized(minutes, 'minute')
  const hours = minutes / 60
  return pluralized(hours, 'hour')
}

type Headline = 'maxSteps' | 'maxCostCents' | 'maxDurationMs'

/** The limit a run will actually get for one key: the smallest one set, else the default. */
export function effectiveLimit(
  key: Headline,
  value: RunLimitsConfig,
  inherited?: RunLimitsSectionProps['inherited'],
): number {
  const set = [value[key], inherited?.[key]].filter((n): n is number => typeof n === 'number' && n > 0)
  return set.length ? Math.min(...set) : DEFAULT_RUN_LIMITS[key]
}

/** "Stops after 50 steps, $1 or 15 minutes, whichever comes first." The cap is named in its currency. */
export function runLimitsSummary(value: RunLimitsConfig, inherited?: RunLimitsSectionProps['inherited'], currency = 'USD'): string {
  const steps = effectiveLimit('maxSteps', value, inherited)
  const cost = effectiveLimit('maxCostCents', value, inherited)
  const time = effectiveLimit('maxDurationMs', value, inherited)
  const others = Object.entries(value.maxCostCentsByCurrency ?? {})
    .filter(([code]) => code !== currency)
    .map(([code, cents]) => formatDollars(cents, code))
  const spend = [formatDollars(cost, currency), ...others].join(', ')
  return `Stops after ${pluralized(steps, 'step')}, ${spend} or ${formatDuration(time)}, whichever comes first.`
}

/** The organization's currency: what a spending cap with no currency of its own is in. */
export function useOrgCurrency(): string {
  const currency = useOrganizationStore((s) => s.currentOrganization?.settings?.currency)
  return currency && /^[A-Z]{3}$/.test(currency) ? currency : 'USD'
}

/**
 * The organization's defaults, as the ceilings above an agent's own. The
 * line counts them in, so it says what a run will really get. Shared by
 * every page that shows this card, so they cannot disagree.
 */
export function useOrgRunLimits(): NonNullable<RunLimitsSectionProps['inherited']> {
  const orgDefaults = useOrganizationStore((s) => s.currentOrganization?.agentDefaults)
  return {
    maxSteps: orgDefaults?.maxStepsPerRun || undefined,
    maxCostCents: orgDefaults?.maxCostPerRun ? Math.floor(orgDefaults.maxCostPerRun * 100) : undefined,
  }
}

/** Currencies offered for a cap of their own; any other three-letter code can be typed too. */
const CURRENCIES = ['USD', 'EUR', 'CHF', 'GBP']

/**
 * Spending caps in other currencies than the organization's. A run only
 * uses models priced in a currency it has a cap for, so this is how an
 * agent gets to use, say, a provider that charges in EUR.
 */
export function OtherCurrencyCaps({
  currency,
  value,
  onChange,
}: {
  currency: string
  value: Record<string, number>
  onChange: (next: Record<string, number>) => void
}) {
  // Currencies added here and not given an amount yet.
  const [pending, setPending] = useState<string[]>([])
  const shown = [...Object.keys(value).filter((code) => code !== currency), ...pending.filter((c) => !(c in value))]
  const offered = CURRENCIES.filter((c) => c !== currency && !shown.includes(c))
  const remove = (code: string) => {
    setPending((p) => p.filter((c) => c !== code))
    if (code in value) {
      const { [code]: _removed, ...rest } = value
      onChange(rest)
    }
  }
  return (
    <div className="space-y-2 sm:col-span-2" data-testid="other-currency-caps">
      <Label>Spending caps in other currencies</Label>
      {shown.map((code) => (
        <div key={code} className="flex items-center gap-2 text-sm" data-testid={`currency-cap-${code}`}>
          <Label htmlFor={`run-limit-cost-${code}`} className="w-40 font-normal">
            Spending cap ({code})
          </Label>
          <Input
            id={`run-limit-cost-${code}`}
            inputMode="decimal"
            className="max-w-[10rem]"
            defaultValue={code in value ? String(value[code] / 100) : ''}
            onChange={(e) => {
              const next = dollarsToCents(e.target.value)
              if (next !== null) onChange({ ...value, [code]: next })
            }}
          />
          <Button type="button" variant="ghost" size="sm" onClick={() => remove(code)}>
            Remove
          </Button>
        </div>
      ))}
      {offered.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {offered.map((code) => (
            <Button key={code} type="button" variant="outline" size="sm" onClick={() => setPending((p) => [...p, code])}>
              Add a cap in {code}
            </Button>
          ))}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Without a cap in a currency, models priced in that currency are not used by this agent.
      </p>
    </div>
  )
}

export function RunLimitsSection({ value, onChange, inherited }: RunLimitsSectionProps) {
  const set = <K extends keyof RunLimitsConfig>(key: K, next: RunLimitsConfig[K]) =>
    onChange({ ...value, [key]: next })
  const currency = useOrgCurrency()

  // The cost field is typed in whole units and kept as text while typing, so
  // "1." does not snap back to "1" before the cents arrive.
  const [costText, setCostText] = useState(value.maxCostCents ? String(value.maxCostCents / 100) : '')

  const placeholder = (n?: number) => (n === undefined ? 'Inherited' : `Inherited: ${n}`)

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <ShieldCheck className="h-4 w-4" />
          Run limits
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm" data-testid="run-limits-summary">{runLimitsSummary(value, inherited, currency)}</p>

        <Disclosure title="Advanced" summary="Change steps, cost, time and error handling">
          <p className="text-xs text-muted-foreground" data-testid="run-limits-help">
            Limits for a single run. Leave a field empty to use your organization&apos;s limit, or the default when it has none. A value
            here may be higher or lower than the default; it never goes past your organization&apos;s limit or your deployment&apos;s.
          </p>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="run-limit-steps">Max steps</Label>
              <Input
                id="run-limit-steps"
                inputMode="numeric"
                value={value.maxSteps ?? ''}
                placeholder={placeholder(inherited?.maxSteps)}
                onChange={(e) => set('maxSteps', numberOrNull(e.target.value))}
              />
              <p className="text-xs text-muted-foreground">
                How many times the agent may loop before the run is stopped.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="run-limit-cost">Spending cap ({currency})</Label>
              <Input
                id="run-limit-cost"
                inputMode="decimal"
                value={costText}
                placeholder={
                  inherited?.maxCostCents ? `Inherited: ${formatDollars(inherited.maxCostCents, currency)}` : 'Inherited'
                }
                onChange={(e) => {
                  setCostText(e.target.value)
                  set('maxCostCents', dollarsToCents(e.target.value))
                }}
              />
              <p className="text-xs text-muted-foreground" data-testid="run-limit-cost-help">
                What one run may spend; the run stops when it reaches it. You can set it above the default {formatDollars(DEFAULT_RUN_LIMITS.maxCostCents, currency)}, up to your organization&apos;s and your deployment&apos;s limit.
                A run only uses models priced in a currency it has a spending cap for.
              </p>
            </div>

            <OtherCurrencyCaps
              currency={currency}
              value={value.maxCostCentsByCurrency ?? {}}
              onChange={(next) => set('maxCostCentsByCurrency', Object.keys(next).length ? next : null)}
            />

            <div className="space-y-1.5">
              <Label htmlFor="run-limit-tokens">Token budget</Label>
              <Input
                id="run-limit-tokens"
                inputMode="numeric"
                value={value.maxTokens ?? ''}
                placeholder={placeholder(inherited?.maxTokens)}
                onChange={(e) => set('maxTokens', numberOrNull(e.target.value))}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="run-limit-wallclock">Timeout (seconds)</Label>
              <Input
                id="run-limit-wallclock"
                inputMode="numeric"
                value={value.maxDurationMs ? Math.round(value.maxDurationMs / 1000) : ''}
                placeholder={
                  inherited?.maxDurationMs
                    ? `Inherited: ${Math.round(inherited.maxDurationMs / 1000)}`
                    : 'Inherited'
                }
                onChange={(e) => {
                  const seconds = numberOrNull(e.target.value)
                  set('maxDurationMs', seconds === null ? null : seconds * 1000)
                }}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="run-limit-tool-calls">Max tool calls</Label>
              <Input
                id="run-limit-tool-calls"
                inputMode="numeric"
                value={value.maxToolCalls ?? ''}
                placeholder="Inherited"
                onChange={(e) => set('maxToolCalls', numberOrNull(e.target.value))}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="run-limit-retries">Tool error retries</Label>
              <Input
                id="run-limit-retries"
                inputMode="numeric"
                value={value.toolErrorRetries ?? ''}
                placeholder="Inherited"
                onChange={(e) => set('toolErrorRetries', numberOrNull(e.target.value))}
              />
              <p className="text-xs text-muted-foreground">
                A tool that sets its own retry count still wins over this.
              </p>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="run-limit-truncation">When the context budget runs out</Label>
              <Select
                value={value.truncationPolicy ?? 'drop_oldest'}
                onValueChange={(v) => set('truncationPolicy', v as RunLimitsConfig['truncationPolicy'])}
              >
                <SelectTrigger id="run-limit-truncation">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="drop_oldest">Drop the oldest turns</SelectItem>
                  <SelectItem value="summarise">Summarise the older turns</SelectItem>
                  <SelectItem value="fail">Stop the run</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="run-limit-feedback">When a tool call fails</Label>
              <Select
                value={value.toolErrorFeedback ?? 'full'}
                onValueChange={(v) =>
                  set('toolErrorFeedback', v as RunLimitsConfig['toolErrorFeedback'])
                }
              >
                <SelectTrigger id="run-limit-feedback">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="full">Show the agent the full error</SelectItem>
                  <SelectItem value="summarised">Show a one-line summary</SelectItem>
                  <SelectItem value="suppressed">Only say that it failed</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                Summarise or suppress when a tool's errors may echo request data back.
              </p>
            </div>
          </div>
        </Disclosure>
      </CardContent>
    </Card>
  )
}
