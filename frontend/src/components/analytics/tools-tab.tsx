import React, { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'
import { AlertTriangle, Code2, Cpu, Wrench } from 'lucide-react'

import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { QueryError } from '@/components/ui/query-error'
import { analyticsApi } from '@/lib/api'
import { toolsQuery } from '@/lib/list-queries'
import { cn } from '@/lib/utils'
import { useOrganizationStore } from '@/store/organization'
import type { Tool, ToolUsageEntry } from '@/types'

import { TABLE_HEAD_CLASS as TH } from './constants'
import { formatDate, formatMs } from './format'
import { TimeframeSelector } from './timeframe-selector'
import { StatCard } from './stat-card'

/** GET /analytics/script-usage. */
interface ScriptUsage {
  scripts: number
  failed: number
  withChanges: number
  cpuMs: number
  calls: number
}

/**
 * The tool-name column, pinned while the rest of the row scrolls. It caps
 * its width on narrow screens and wraps long names instead of cutting them.
 */
const STICKY_NAME = 'sticky left-0 z-10 max-w-[45vw] sm:max-w-none'

export function ToolsTab() {
  const { currentOrganization } = useOrganizationStore()
  const [timeframe, setTimeframe] = useState('7d')

  const { data: toolUsage, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['analytics-tool-usage', currentOrganization?.id, timeframe],
    queryFn: () => analyticsApi.getToolUsage(timeframe),
    enabled: !!currentOrganization,
  })

  const { data: toolsPage } = useQuery({
    ...toolsQuery(currentOrganization?.id),
    enabled: !!currentOrganization,
  })
  const tools: Tool[] = toolsPage?.items ?? []
  const toolMap = Object.fromEntries(tools.map((t: Tool) => [t.id, t]))

  // Scripts agents ran in code mode, and the sandbox CPU they used: shown
  // only once there are any.
  const { data: scripts } = useQuery({
    queryKey: ['analytics-script-usage', currentOrganization?.id, timeframe],
    queryFn: () => analyticsApi.getScriptUsage(timeframe) as Promise<ScriptUsage>,
    enabled: !!currentOrganization,
  })

  return (
    <div>
      <TimeframeSelector value={timeframe} onChange={setTimeframe} />
      {scripts && scripts.scripts > 0 && (
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="script-usage">
          <StatCard icon={Code2} label="Scripts run" value={scripts.scripts.toLocaleString()} />
          <StatCard icon={Wrench} label="Calls from scripts" value={scripts.calls.toLocaleString()} />
          <StatCard icon={Cpu} label="Sandbox CPU" value={formatMs(scripts.cpuMs)} />
          <StatCard icon={AlertTriangle} label="Scripts that failed" value={scripts.failed.toLocaleString()} />
        </div>
      )}
      {isLoading ? (
        <div className="flex items-center justify-center h-48">
          <LoadingSpinner size="lg" />
        </div>
      ) : isError ? (
        // Without this branch a failed fetch fell through to the empty
        // state and reported "no tool usage data" for a broken request.
        <QueryError error={error} onRetry={() => refetch()} title="Couldn't load tool usage" />
      ) : Array.isArray(toolUsage) && toolUsage.length > 0 ? (
        // On a phone the table is wider than the screen and scrolls sideways;
        // the name column stays put so a row never loses which tool it is.
        <div className="rounded-lg border bg-card overflow-x-auto" data-testid="tool-usage-table">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left bg-muted">
                <th className={cn(TH, STICKY_NAME, 'bg-muted')}>Tool</th>
                <th className={`${TH} text-right`}>Executions</th>
                <th className={`${TH} text-right`}>Success rate</th>
                <th className={`${TH} text-right`}>Avg time</th>
                <th className={`${TH} text-right`}>Last used</th>
              </tr>
            </thead>
            <tbody>
              {toolUsage.map((t: ToolUsageEntry) => {
                const name = toolMap[t.toolId]?.name || t.toolName
                return (
                  <tr key={t.toolId} className="border-b last:border-0 hover:bg-muted/30">
                    <td className={cn('px-4 py-3', STICKY_NAME, 'bg-card')}>
                      {name ? (
                        <Link
                          to={`/tools/${t.toolId}`}
                          className="font-medium hover:underline text-sm break-words"
                        >
                          {name}
                        </Link>
                      ) : (
                        // The tool is gone, so there is no page to link to.
                        <span className="text-sm text-muted-foreground" title={t.toolId}>
                          Deleted tool{' '}
                          <span className="font-mono text-xs">{t.toolId.slice(0, 8)}</span>
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-medium">
                      {t.totalExecutions.toLocaleString()}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <span
                        className={cn(
                          'font-medium',
                          t.successRate >= 90
                            ? 'text-green-600 dark:text-green-400'
                            : t.successRate >= 70
                              ? 'text-yellow-600 dark:text-yellow-400'
                              : 'text-red-600 dark:text-red-400',
                        )}
                      >
                        {t.successRate}%
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right text-muted-foreground">
                      {formatMs(t.avgExecutionTime)}
                    </td>
                    <td className="px-4 py-3 text-right text-xs text-muted-foreground">
                      {formatDate(t.lastUsed)}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="text-center py-12">
          <Wrench className="h-10 w-10 text-muted-foreground mx-auto mb-3" />
          <p className="text-sm font-medium text-muted-foreground">No tool usage data</p>
          <p className="text-xs text-muted-foreground mt-1">
            Tool execution stats will appear here once tools are used.
          </p>
        </div>
      )}
    </div>
  )
}
