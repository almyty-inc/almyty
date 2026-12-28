import { useEffect, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'

import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { DETAIL_TITLE_CLASSES } from '@/components/layout/page-header'
import { asProviderList, useModelCards, useProviderList } from '@/components/model-picker'
import { agentsApi } from '@/lib/api'
import { agentTemplatesQuery } from '@/lib/list-queries'
import { captureEvent } from '@/lib/analytics'
import { getApiErrorMessage } from '@/lib/api-error'
import { parseTemplateSettings, readHandoff, readTemplateId, readTemplateSettings } from '@/lib/template-start'
import { templateDraftModels, type TemplateSummary } from '@/lib/template-draft'

/** Where an unknown or malformed example id leads: an empty new agent, no error. */
export const UNKNOWN_TEMPLATE_PATH = '/agents/new'

/**
 * `/start/<template id>`: where a "Build this" link ends after sign-up or
 * sign-in. Makes the person's own draft of the example and opens it in the
 * builder. The draft starts on one of the organization's own connections
 * (the starter model for a new account); nothing from anyone else's account
 * comes with it. Signing in twice lands on the same draft (the backend
 * hands back the one made in the last day).
 */
export function StartFromTemplatePage() {
  const { templateId: raw } = useParams<{ templateId: string }>()
  const templateId = readTemplateId(raw)
  // What the visitor changed on the try page before signing up (travel
  // time): as plain settings, or as the try page's sealed handoff token.
  const [searchParams] = useSearchParams()
  const settingsParam = readTemplateSettings(searchParams.get('settings'))
  const handoffParam = readHandoff(searchParams.get('handoff'))
  const navigate = useNavigate()
  const providersQuery = useProviderList()
  const cardsQuery = useModelCards()
  const templatesQuery = useQuery(agentTemplatesQuery)
  const started = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    if (started.current) return
    if (!templateId) {
      started.current = true
      navigate(UNKNOWN_TEMPLATE_PATH, { replace: true })
      return
    }
    if (templatesQuery.isLoading || providersQuery.isLoading || cardsQuery.isLoading) return
    const template = ((templatesQuery.data ?? []) as TemplateSummary[]).find((t) => t.id === templateId)
    if (!template && !templatesQuery.isError) {
      started.current = true
      navigate(UNKNOWN_TEMPLATE_PATH, { replace: true })
      return
    }
    started.current = true
    const models = template
      ? templateDraftModels(template, asProviderList(providersQuery.data), cardsQuery.data ?? [])
      : undefined
    const open = (agent: { id: string }) => {
      captureEvent('template_draft_opened', { template: templateId, changed_before_signup: !!(settingsParam || handoffParam) })
      navigate(`/agents/${agent.id}/edit`, { replace: true })
    }
    const settings = parseTemplateSettings(settingsParam)
    agentsApi
      .createFromTemplate(templateId, models, settings, handoffParam)
      // A model the server refuses for this person (a connection they may
      // not use) must not cost them the draft: make it without one.
      .catch((err) => (models && err?.response?.status === 400 ? agentsApi.createFromTemplate(templateId, undefined, settings, handoffParam) : Promise.reject(err)))
      .then(open)
      .catch((err) => {
        if (err?.response?.status === 404) {
          navigate(UNKNOWN_TEMPLATE_PATH, { replace: true })
          return
        }
        setError(getApiErrorMessage(err, 'Your copy of the example could not be made.'))
      })
  }, [attempt, templateId, settingsParam, handoffParam, navigate, templatesQuery.isLoading, templatesQuery.isError, templatesQuery.data, providersQuery.isLoading, providersQuery.data, cardsQuery.isLoading, cardsQuery.data])

  if (error) {
    return (
      <div className="mx-auto max-w-md space-y-4 py-16 text-center" role="alert">
        <h1 className={DETAIL_TITLE_CLASSES}>Your copy of the example is not ready</h1>
        <p className="text-sm text-muted-foreground">{error}</p>
        <div className="flex justify-center gap-2">
          <Button
            onClick={() => {
              setError(null)
              started.current = false
              setAttempt((n) => n + 1)
            }}
          >
            Try again
          </Button>
          <Button variant="outline" asChild>
            <Link to="/agents">Open your agents</Link>
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col items-center gap-3 py-16" role="status" aria-label="Making your copy of the example">
      <LoadingSpinner size="lg" />
      <p className="text-sm text-muted-foreground">Making your own copy of the example…</p>
    </div>
  )
}
