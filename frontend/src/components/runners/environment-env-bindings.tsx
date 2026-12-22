/**
 * An environment's secret variables: each one a variable name on the
 * machine, filled from a field of a credential on the Credentials page
 * (backend hosted-runners `envBindings`). Picked, or created here, with the
 * same CredentialPicker every form uses; nothing opens over the page.
 */
import { Plus, X } from 'lucide-react'

import { CredentialPicker } from '@/components/credentials/credential-picker'
import { useConnectors } from '@/components/connections/connect-flow'
import { useConnectionOptions } from '@/components/connections/connection-select'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { Connection, Connector } from '@/types/connections'

export interface EnvBinding {
  connectionId: string
  field: string
  envVar: string
}

/** A variable name the machine accepts: upper case, not one almyty sets itself (backend ENV_VAR_RE). */
export const ENV_VAR_RE = /^(?!ALMYTY_)(?!HOME$)(?!PATH$)(?!ANTHROPIC_BASE_URL$)(?!OPENAI_BASE_URL$)[A-Z_][A-Z0-9_]{0,127}$/

/** What is wrong with one binding, or null. */
export function envBindingProblem(binding: EnvBinding, all: EnvBinding[]): string | null {
  if (!binding.envVar) return 'Name the variable.'
  if (!ENV_VAR_RE.test(binding.envVar)) return 'Upper-case letters, digits and underscores, and not ALMYTY_*, HOME, PATH, ANTHROPIC_BASE_URL or OPENAI_BASE_URL.'
  if (all.filter((b) => b.envVar === binding.envVar).length > 1) return 'Each variable once.'
  if (!binding.connectionId) return 'Pick the credential it comes from.'
  if (!binding.field) return 'Pick the field.'
  return null
}

/** The fields a credential of this service holds, secret ones first. */
export function connectorFields(connector: Connector | null | undefined): Array<{ key: string; title: string; secret: boolean }> {
  const out: Array<{ key: string; title: string; secret: boolean }> = []
  const seen = new Set<string>()
  for (const method of connector?.connect ?? []) {
    const properties = (method.schema as { properties?: Record<string, { title?: string; 'x-secret'?: boolean }> } | undefined)?.properties ?? {}
    for (const [key, prop] of Object.entries(properties)) {
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ key, title: prop?.title || key, secret: prop?.['x-secret'] === true })
    }
  }
  return out.sort((a, b) => Number(b.secret) - Number(a.secret))
}

interface EnvBindingsFieldProps {
  value: EnvBinding[]
  onChange: (next: EnvBinding[]) => void
  /** Show each row's problem (after a submit was tried). */
  showProblems?: boolean
  disabled?: boolean
  /** Skip the fetches (tests). */
  connections?: Connection[]
  connectors?: Connector[]
}

export function EnvBindingsField({ value, onChange, showProblems, disabled, connections, connectors }: EnvBindingsFieldProps) {
  const connectorsQuery = useConnectors()
  const allConnectors = connectors ?? connectorsQuery.data ?? []
  const options = useConnectionOptions({ connections })
  const set = (i: number, patch: Partial<EnvBinding>) => onChange(value.map((b, j) => (j === i ? { ...b, ...patch } : b)))
  const fieldsOf = (connectionId: string) => {
    const credential = options.all.find((c) => c.id === connectionId)
    return connectorFields(allConnectors.find((c) => c.key === credential?.connectorKey))
  }
  return (
    <div className="space-y-3" data-testid="env-bindings">
      <div className="space-y-0.5">
        <Label>Secret variables <span className="font-normal text-muted-foreground">(optional)</span></Label>
        <p className="text-xs text-muted-foreground">
          Variables the machine gets from a credential, for example GH_TOKEN for the gh command. The value stays in Credentials; the machine reads it when it starts.
        </p>
      </div>
      {value.map((binding, i) => {
        const fields = fieldsOf(binding.connectionId)
        const problem = showProblems ? envBindingProblem(binding, value) : null
        return (
          <div key={i} className="space-y-3 rounded-lg border p-3" data-testid={`env-binding-${i}`}>
            <div className="grid gap-3 sm:grid-cols-[12rem_1fr_auto] sm:items-start">
              <div className="space-y-1.5">
                <Label htmlFor={`env-binding-${i}-var`}>Variable</Label>
                <Input
                  id={`env-binding-${i}-var`}
                  value={binding.envVar}
                  onChange={(e) => set(i, { envVar: e.target.value.toUpperCase() })}
                  placeholder="GH_TOKEN"
                  className="font-mono"
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              <CredentialPicker
                id={`env-binding-${i}-credential`}
                label="From credential"
                value={binding.connectionId}
                connections={connections}
                defaultName={binding.envVar ? `${binding.envVar} token` : undefined}
                disabled={disabled}
                onChange={(credential) => {
                  const first = credential ? connectorFields(allConnectors.find((c) => c.key === credential.connectorKey))[0]?.key : undefined
                  set(i, { connectionId: credential?.id ?? '', field: first ?? binding.field ?? '' })
                }}
              />
              <Button type="button" variant="ghost" size="icon" className="sm:mt-6" onClick={() => onChange(value.filter((_, j) => j !== i))} aria-label={`Remove ${binding.envVar || 'this variable'}`} disabled={disabled}>
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </div>
            {binding.connectionId && fields.length === 0 && (
              <div className="space-y-1.5 sm:w-72">
                <Label htmlFor={`env-binding-${i}-field`}>Field</Label>
                <Input id={`env-binding-${i}-field`} value={binding.field} onChange={(e) => set(i, { field: e.target.value.trim() })} placeholder="apiKey" className="font-mono" autoComplete="off" spellCheck={false} />
              </div>
            )}
            {(fields.length > 1 || (fields.length === 1 && binding.field !== fields[0].key)) && (
              <div className="space-y-1.5 sm:w-72">
                <Label htmlFor={`env-binding-${i}-field`}>Field</Label>
                <Select value={binding.field} onValueChange={(field) => set(i, { field })} disabled={disabled}>
                  <SelectTrigger id={`env-binding-${i}-field`}><SelectValue placeholder="Pick a field" /></SelectTrigger>
                  <SelectContent>
                    {fields.map((f) => <SelectItem key={f.key} value={f.key}>{f.title}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
            {problem && <p role="alert" className="text-xs text-destructive">{problem}</p>}
          </div>
        )
      })}
      <button
        type="button"
        className="inline-flex items-center gap-1 text-sm text-primary hover:underline disabled:opacity-50"
        onClick={() => onChange([...value, { connectionId: '', field: '', envVar: '' }])}
        disabled={disabled}
        data-testid="env-binding-add"
      >
        <Plus className="h-3.5 w-3.5" aria-hidden />
        Add a variable
      </button>
    </div>
  )
}
