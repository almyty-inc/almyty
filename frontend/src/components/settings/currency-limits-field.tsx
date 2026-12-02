import { useState } from 'react'
import { X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { isCurrencyCode, parseAmount } from '@/lib/currency-limits'

/** One currency's default per-run limit as edited: the amount as typed. */
export interface CurrencyLimitRow {
  currency: string
  amount: string
}

/** Rows from the stored map, sorted by currency. */
export function rowsFromLimits(limits: Record<string, number> | null | undefined): CurrencyLimitRow[] {
  return Object.entries(limits ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ currency, amount: String(amount) }))
}

/** The map to store, or an error naming the row that is not usable. */
export function limitsFromRows(rows: CurrencyLimitRow[]): { limits: Record<string, number> } | { error: string } {
  const limits: Record<string, number> = {}
  for (const row of rows) {
    const amount = parseAmount(row.amount)
    if (amount === null || amount <= 0) return { error: `Enter a limit above zero for ${row.currency}, or remove it.` }
    limits[row.currency] = amount
  }
  return { limits }
}

const COMMON = ['EUR', 'CHF', 'GBP', 'USD']

/**
 * Settings, Agent defaults: the default per-run limit in each currency
 * other than the organization's. An agent uses a model priced in one of
 * these only with a limit in it; this is that limit for every agent that
 * sets none of its own. The connect page adds a row when a provider's
 * models are priced in a new currency.
 */
export function CurrencyLimitsField({
  rows,
  onChange,
  orgCurrency,
}: {
  rows: CurrencyLimitRow[]
  onChange: (rows: CurrencyLimitRow[]) => void
  orgCurrency: string
}) {
  const [adding, setAdding] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const taken = new Set([orgCurrency, ...rows.map((r) => r.currency)])
  const suggestions = COMMON.filter((c) => !taken.has(c))

  const add = (raw: string) => {
    const code = raw.trim().toUpperCase()
    if (!isCurrencyCode(code)) return setProblem('Use a three-letter currency code, such as EUR.')
    if (code === orgCurrency) return setProblem(`${code} is the organization's currency: its limit is "Max cost per run" above.`)
    if (taken.has(code)) return setProblem(`${code} already has a limit.`)
    setProblem(null)
    setAdding('')
    onChange([...rows, { currency: code, amount: '1.00' }])
  }

  return (
    <div className="space-y-3" data-testid="currency-limits">
      <div className="space-y-1">
        <Label className="text-sm font-medium text-muted-foreground">Max cost per run in other currencies</Label>
        <p className="text-xs text-muted-foreground">
          Nothing is converted. An agent uses a model priced in another currency only with a limit in that currency: its own,
          or the one set here.
        </p>
      </div>
      {rows.length === 0 && <p className="text-sm text-muted-foreground">None yet.</p>}
      {rows.map((row, i) => (
        <div key={row.currency} className="flex items-center gap-2" data-testid={`currency-limit-row-${row.currency}`}>
          <Label htmlFor={`currency-limit-${row.currency}`} className="w-12 font-mono">
            {row.currency}
          </Label>
          <Input
            id={`currency-limit-${row.currency}`}
            aria-label={`Max cost per run (${row.currency})`}
            inputMode="decimal"
            className="w-32"
            value={row.amount}
            onChange={(e) => onChange(rows.map((r, j) => (j === i ? { ...r, amount: e.target.value } : r)))}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={`Remove the ${row.currency} limit`}
            onClick={() => onChange(rows.filter((_, j) => j !== i))}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          aria-label="Currency to add"
          placeholder="EUR"
          maxLength={3}
          className="w-24 uppercase"
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              add(adding)
            }
          }}
        />
        <Button type="button" variant="outline" size="sm" onClick={() => add(adding)}>
          Add currency
        </Button>
        {suggestions.map((c) => (
          <Button key={c} type="button" variant="ghost" size="sm" onClick={() => add(c)}>
            + {c}
          </Button>
        ))}
      </div>
      {problem && (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      )}
    </div>
  )
}
