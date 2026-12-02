import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router-dom'

import { FormPage } from '@/components/layout/form-page'
import { CredentialForm } from '@/components/credentials/credential-form'
import { modelServiceId, modelServiceType } from '@/components/credentials/services'
import { providerPath } from '@/components/llm-providers/paths'
import { safeReturnTo } from '@/lib/return-to'
import { useNotifications } from '@/store/app'
import { pluralized } from '@/lib/utils'
import { useOrganizationStore } from '@/store/organization'
import { useOrganizationRole } from '@/hooks/use-organization-role'
import { organizationsApi } from '@/lib/api'
import { currenciesOf, orgDefaultCovers } from '@/lib/currency-limits'
import { CurrencyLimitStep } from '@/components/llm-providers/currency-limit-step'
import type { Organization } from '@/types'

/**
 * Connect a provider (/models/providers/new): the add-credential form,
 * listing only model providers. Name the connection, pick the provider,
 * paste its key. The picked provider lives in the URL (?type=openai).
 * It starts and ends on Models: saving opens the new connection's page,
 * where its models are (all offered until some are unticked), or goes
 * back to the page that sent you (?returnTo=). The key is kept as a
 * credential too, and shows on Credentials as this connection's.
 */
export function ConnectProviderPage() {
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()
  const notifications = useNotifications()
  const queryClient = useQueryClient()
  const currentOrganization = useOrganizationStore((s) => s.currentOrganization)
  const upsertOrganization = useOrganizationStore((s) => s.upsertOrganization)
  const { canManage } = useOrganizationRole()
  const returnTo = safeReturnTo(searchParams.get('returnTo'))
  const type = searchParams.get('type')
  // A provider saved whose models are priced in a currency the organization
  // has no default limit for: the page asks for one before it moves on.
  const [askLimit, setAskLimit] = useState<{ providerId: string; providerName: string; currencies: string[]; org: Organization } | null>(null)

  useEffect(() => {
    document.title = 'Connect a provider | almyty'
    return () => {
      document.title = 'almyty'
    }
  }, [])

  const pick = (next: string | null) => {
    const params = new URLSearchParams(searchParams)
    const nextType = modelServiceType(next)
    if (nextType) params.set('type', nextType)
    else params.delete('type')
    setSearchParams(params, { replace: true })
  }

  /** The organization as stored, defaults and currency included (the store's copy may lack them). */
  const loadOrganization = async (): Promise<Organization | null> => {
    if (!currentOrganization?.id) return null
    try {
      return await queryClient.fetchQuery({
        queryKey: ['organization-details', currentOrganization.id],
        queryFn: () => organizationsApi.getById(currentOrganization.id),
      })
    } catch {
      return currentOrganization
    }
  }

  return (
    <FormPage
      title="Connect a provider"
      description="Its models show up in Models and in every model picker. Several connections of one provider are fine, each with its own key."
      back={{ to: returnTo ?? '/models', label: returnTo ? 'Back' : 'Models' }}
      width="narrow"
    >
      {askLimit ? (
        <CurrencyLimitStep
          providerName={askLimit.providerName}
          currencies={askLimit.currencies}
          organizationId={askLimit.org.id}
          agentDefaults={askLimit.org.agentDefaults}
          canManage={canManage}
          onDone={async (saved) => {
            if (saved) {
              notifications.success('Limit saved', `Agents can use what ${askLimit.providerName} offers now.`)
              upsertOrganization({ ...askLimit.org, agentDefaults: saved })
              await queryClient.invalidateQueries({ queryKey: ['organization-details'] })
            }
            navigate(returnTo ?? providerPath(askLimit.providerId))
          }}
        />
      ) : (
        <CredentialForm
          modelsOnly
          idPrefix="connect"
          service={type ? modelServiceId(type) : null}
          onServiceChange={pick}
          onSaved={async (saved) => {
            if (!saved.provider) return
            const count = saved.models.length
            notifications.success('Connected', count === 0 ? `${saved.provider.name} lists no models yet.` : `${saved.provider.name} offers ${pluralized(count, 'model', 'models')}.`)
            const org = await loadOrganization()
            const uncovered = org ? currenciesOf(saved.models as any).filter((c) => !orgDefaultCovers(c, org)) : []
            if (org && uncovered.length) {
              setAskLimit({ providerId: saved.provider.id, providerName: saved.provider.name, currencies: uncovered, org })
              return
            }
            navigate(returnTo ?? providerPath(saved.provider.id))
          }}
        />
      )}
    </FormPage>
  )
}
