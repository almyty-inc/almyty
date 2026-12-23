import { useQuery } from '@tanstack/react-query'
import { AlertTriangle } from 'lucide-react'
import { agentsApi } from '@/lib/api'
import type { Agent, AgentExecution } from '@/types'
import { formatDateTime } from '@/lib/utils'
import { WAITING_APPROVAL, WaitingApprovalBanner } from './waiting-approval'
import { stoppedOn } from '@/lib/run-stopped'

const FAILED = new Set(['failed', 'timeout'])

/**
 * If the most recent thing this agent did failed, say so at the top of
 * its page. Until now a failing agent looked identical to an idle one
 * unless someone opened the runs tab.
 */
export function RunFailureBanner({ agent, executions }: { agent: Agent; executions: AgentExecution[] }) {
  const autonomous = agent.mode === 'autonomous'
  const { data: runs } = useQuery({
    queryKey: ['agent-latest-run', agent.id],
    queryFn: async () => {
      const d: any = await agentsApi.listRuns(agent.id, { limit: 1 })
      const list = Array.isArray(d) ? d : d?.runs || d?.data || []
      return list as Array<{ id: string; status: string; error?: string | null; createdAt: string }>
    },
    enabled: autonomous,
    staleTime: 15_000,
    // A run waiting for a person is decided elsewhere too (Approvals, another
    // tab): keep asking while it waits, so the amber banner goes once it moves on.
    refetchInterval: (query) => (query.state.data?.[0]?.status === WAITING_APPROVAL ? 5_000 : false),
  })

  const latest = autonomous ? runs?.[0] : executions[0]
  // Waiting for a person is not a failure: said in amber, with the way to Approvals.
  if (latest?.status === WAITING_APPROVAL) return <WaitingApprovalBanner run={latest as { error?: string | null }} />
  if (!latest || !FAILED.has(latest.status)) return null
  const when = new Date(latest.createdAt)
  const whenLabel = Number.isNaN(when.getTime()) ? '' : formatDateTime(when)
  const detail = (latest as any).error as string | undefined
  const roleFailure = /role ["'].*["'] (could not be filled|needs a model)|no models are registered/i.test(detail ?? '')
  // Stopped on a limit (lib/run-stopped.ts): which one, and what it had done before.
  const stopped = stoppedOn(latest as { status: string; metadata?: Record<string, any> | null })

  return (
    <div role="alert" className="flex items-start gap-2 rounded-lg border border-danger-border bg-danger-subtle p-3 text-sm">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
      <div className="space-y-1">
        <p className="font-medium">
          {stopped ? <>The last run {stopped.label.replace(/^Stopped/, 'stopped')}</> : <>The last run {latest.status === 'timeout' ? 'timed out' : 'failed'}</>}
          {whenLabel && <> ({whenLabel})</>}.
          {stopped && stopped.actions.length > 0 && <> It had already done: {stopped.actions.map((a) => a.name).join(', ')}.</>}
        </p>
        {detail && <p className="break-words font-mono text-xs text-muted-foreground">{detail}</p>}
        <p className="text-muted-foreground">
          {roleFailure
            ? 'Add a model to this organization in Models, then configure the required role on the Execution tab and retry.'
            : 'Review this run and its error details before retrying.'}
        </p>
      </div>
    </div>
  )
}
