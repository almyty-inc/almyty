import { useState, type FormEvent } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'
import { Form } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Field, FormSection } from '@/components/layout/form-page'
import { llmProvidersApi } from '@/lib/api'
import { getApiErrorMessage } from '@/lib/api-error'
import { useNotifications } from '@/store/app'
import { providerTileLabel, type ProviderTypeInfo } from './provider-catalog'
import { buildProviderUpdateBody, configFromFields, fieldValuesFromConfig, profileFieldErrors, type ProviderConfigField } from './schema'

/** What the server says about one provider type (GET /llm-providers/provider-types), shared with the connect form's cache. */
export function useProviderTypeInfo(type: string): ProviderTypeInfo | undefined {
  const typesQuery = useQuery({
    queryKey: ['llm-provider-types'],
    queryFn: async () => {
      const rows = await llmProvidersApi.providerTypes()
      return (Array.isArray(rows) ? rows : []) as ProviderTypeInfo[]
    },
    staleTime: 10 * 60_000,
    retry: false,
  })
  return typesQuery.data?.find((t) => t.type === type)
}

/**
 * The values a provider asked for when it was connected (a proxy address,
 * a product id, a deployment and its zone, a region...), editable on its
 * page. The same fields, rules and words as the connect form.
 */
export function ProviderConnectionSettings({ provider, onSaved }: { provider: { id: string; name: string; type: string; configuration?: Record<string, any> | null }; onSaved: () => void }) {
  const info = useProviderTypeInfo(provider.type)
  const fields = info?.fields ?? []
  if (fields.length === 0) return null
  return <ConnectionFieldsForm key={`${provider.id}-${fields.map((f) => f.path).join(',')}`} provider={provider} fields={fields} onSaved={onSaved} />
}

function ConnectionFieldsForm({ provider, fields, onSaved }: { provider: { id: string; name: string; type: string; configuration?: Record<string, any> | null }; fields: ProviderConfigField[]; onSaved: () => void }) {
  const notifications = useNotifications()
  const stored = fieldValuesFromConfig(fields, provider.configuration)
  const [values, setValues] = useState<Record<string, string>>(stored)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const id = (path: string) => `provider-field-${path.replace(/\./g, '-')}`

  const save = useMutation({
    mutationFn: (profileConfig: Record<string, any>) =>
      llmProvidersApi.update(provider.id, buildProviderUpdateBody({ name: provider.name, profileConfig })),
    onSuccess: () => {
      notifications.success('Saved', 'Connection settings saved.')
      onSaved()
    },
    onError: (error) => notifications.error('Could not save', getApiErrorMessage(error, 'The connection settings were not saved.')),
  })

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const next = profileFieldErrors(fields, values)
    setErrors(next)
    if (Object.keys(next).length > 0) return
    const profileConfig = configFromFields(values)
    // A top-level value that was set and is now empty is cleared (a
    // Privatemode proxy address, to go back to its own API); a nested one
    // goes with its group, which is sent whole.
    for (const f of fields) {
      if (!f.path.includes('.') && stored[f.path] && !values[f.path]?.trim()) profileConfig[f.path] = ''
    }
    save.mutate(profileConfig)
  }

  return (
    <FormSection title="Connection" description={`What ${providerTileLabel(provider.type)} needs besides the key.`}>
      <Form className="max-w-md space-y-4" onSubmit={submit} aria-label="Connection settings" data-testid="provider-connection-settings">
        {fields.map((field) => (
          <Field key={field.path} id={id(field.path)} label={`${field.label}${field.required ? '' : ' (optional)'}`} hint={field.hint} error={errors[field.path]}>
            {field.options ? (
              <Select value={values[field.path] ?? ''} onValueChange={(v) => setValues((prev) => ({ ...prev, [field.path]: v }))}>
                <SelectTrigger id={id(field.path)} aria-label={field.label}>
                  <SelectValue placeholder={field.options[0]?.label} />
                </SelectTrigger>
                <SelectContent>
                  {field.options.map((o) => (
                    <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <Input
                value={values[field.path] ?? ''}
                onChange={(e) => {
                  setValues((prev) => ({ ...prev, [field.path]: e.target.value }))
                  setErrors((prev) => ({ ...prev, [field.path]: '' }))
                }}
                placeholder={field.placeholder}
              />
            )}
          </Field>
        ))}
        <Button type="submit" size="sm" disabled={save.isPending}>
          {save.isPending ? 'Saving...' : 'Save connection settings'}
        </Button>
      </Form>
    </FormSection>
  )
}

/**
 * Said under a provider's models when its prices come from the vendor's
 * own list and that list was last checked long ago: the prices are still
 * used, and may be out of date.
 */
export function PriceListCheckedNote({ type }: { type: string }) {
  const checked = useProviderTypeInfo(type)?.priceListChecked
  if (!checked) return null
  return (
    <p className="text-xs text-muted-foreground" data-testid="price-list-checked">
      Prices are from {providerTileLabel(type)}&apos;s own price list, checked {checked}. They may have changed since.
    </p>
  )
}
