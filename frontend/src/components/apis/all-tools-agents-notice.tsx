/**
 * Tools made on an API also go to every agent that has that API's "All
 * tools" under Capabilities (agentConfig.apiIds): that is what "including
 * ones added later" means. Nothing said so where the tools were made, so a
 * new tool reached an agent without anyone deciding it. This names those
 * agents, with a link to each, wherever tools are made on an API. It
 * changes nothing about who gets them.
 */
import { Fragment } from 'react'
import { Link } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Info } from 'lucide-react'

import { agentsApi } from '@/lib/api'
import { cn } from '@/lib/utils'

export function allToolsAgentsQuery(apiId: string) {
  return {
    queryKey: ['agents', 'all-tools-of', apiId],
    queryFn: async (): Promise<Array<{ id: string; name: string }>> => {
      const rows = await agentsApi.listWithAllToolsOf(apiId)
      return (Array.isArray(rows) ? rows : []).filter((a: any) => a && typeof a.id === 'string').map((a: any) => ({ id: a.id, name: a.name || 'Unnamed agent' }))
    },
  }
}

export function AllToolsAgentsNotice({ apiId, className }: { apiId: string | null | undefined; className?: string }) {
  const { data } = useQuery({ ...allToolsAgentsQuery(apiId ?? ''), enabled: !!apiId && apiId !== 'none' })
  const agents = data ?? []
  if (!apiId || agents.length === 0) return null
  return (
    <p role="note" className={cn('flex items-start gap-2 rounded-md bg-info-subtle px-3 py-2 text-sm text-info', className)} data-testid="all-tools-agents-notice">
      <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
      <span>
        New tools on this API are also available to:{' '}
        {agents.map((a, i) => (
          <Fragment key={a.id}>
            {i > 0 && ', '}
            <Link to={`/agents/${a.id}`} className="font-medium underline underline-offset-2">
              {a.name}
            </Link>
          </Fragment>
        ))}
        . {agents.length === 1 ? 'It has' : 'They have'} &quot;All tools&quot; of this API.
      </span>
    </p>
  )
}
