import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { AlertCircle, CheckCircle2 } from 'lucide-react'

import { asProviderList, useModelCards, useProviderList } from '@/components/model-picker'
import { agentsApi } from '@/lib/api'
import { templateNeeds, type TemplateSummary } from '@/lib/template-draft'
import { pluralized } from '@/lib/utils'
import type { AgentModels } from '@/types'

export interface TemplateDraftNoticeProps {
  /** `metadata.templateId` of the agent being edited. */
  templateId: string
  /** The page's current models and tools, so the list follows each change. */
  models: AgentModels | null | undefined
  toolIds: string[]
}

/**
 * Above a draft made from one of the website's examples: what it still
 * needs before it runs as the example showed (a model, a second provider,
 * your own source), and what a typical run costs on the model it is set to.
 * Said before the first run, not after it fails.
 */
export function TemplateDraftNotice({ templateId, models, toolIds }: TemplateDraftNoticeProps) {
  const templatesQuery = useQuery({
    queryKey: ['agent-templates'],
    queryFn: async () => ((await agentsApi.getTemplates()) || []) as TemplateSummary[],
  })
  const providersQuery = useProviderList()
  const cardsQuery = useModelCards()
  const template = (templatesQuery.data ?? []).find((t) => t.id === templateId)
  if (!template || !template.needs?.length || !providersQuery.data || !cardsQuery.data) return null

  const lines = templateNeeds(template, {
    models,
    toolIds,
    providers: asProviderList(providersQuery.data),
    cards: cardsQuery.data,
  })
  const missing = lines.filter((l) => !l.met)

  return (
    <section
      aria-label="Before you run it"
      data-testid="template-draft-notice"
      className="shrink-0 border-b bg-surround px-4 py-3"
    >
      <div className="mx-auto max-w-4xl space-y-2 text-sm">
        <p className="font-semibold text-foreground">
          Your own copy of the example &ldquo;{template.name}&rdquo;
          {missing.length > 0 ? `: ${pluralized(missing.length, 'thing')} to set up before you run it` : ', ready to run'}
        </p>
        <ul className="space-y-1.5">
          {lines.map((line) => (
            <li key={line.kind} className="flex items-start gap-2" data-testid={`template-need-${line.kind}`} data-met={line.met}>
              {line.met ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-success" aria-label="Done" />
              ) : (
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-label="Missing" />
              )}
              <span>
                <span className="font-medium text-foreground">{line.label}.</span>{' '}
                <span className="text-muted-foreground">{line.detail}</span>
                {!line.met && line.kind !== 'source' && (
                  <>
                    {' '}
                    <Link to="/models" className="font-semibold text-primary hover:text-primary-hover">
                      Models
                    </Link>
                  </>
                )}
                {!line.met && line.kind === 'source' && (
                  <>
                    {' '}
                    <Link to="/apis/new" className="font-semibold text-primary hover:text-primary-hover">
                      Connect an API
                    </Link>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          Only the example&apos;s name and wording were copied. No keys, connections or data from anyone else&apos;s account came
          with it. It is a draft: nothing runs until you try it.
        </p>
      </div>
    </section>
  )
}
