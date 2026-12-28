/**
 * Overview tab for the agent detail page. Contains Try-It panel,
 * integration snippets, webhook/schedule config, recent runs,
 * pipeline info, version history, change history, and audit log.
 */
import React, { useState } from 'react'
import { Form } from '@/components/ui/form'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Play,
  Loader2,
  Calculator,
  History,
  Clock,
  Webhook,
  Save,
  RotateCcw,
  ChevronDown,
  ChevronUp,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

import { agentsApi, filesApi } from '@/lib/api'
import { AttachButton, AttachmentChips, useChatAttachments } from '@/components/hosted-chat/chat-attachments'
import { EmptyState } from '@/components/ui/empty-state'
import { Disclosure } from '@/components/ui/disclosure'
import { QueryError } from '@/components/ui/query-error'
import { getApiErrorMessage } from '@/lib/api-error'
import { useNotifications } from '@/store/app'
import { useLeaveGuard } from '@/hooks/use-leave-guard'
import { formatDateTime, formatRelativeTime } from '@/lib/utils'
import { costTitle, formatCost, formatCosts, formatDuration } from '@/lib/format'
import { diffObjects, formatDiffValue } from './constants'
import { IntegrationSnippets } from './integration-snippets'
import { AgentConfigPanel } from './agent-config-panel'
import { ExecutionRouting } from './routing-attribution'
import { DeliveryNote, ScheduleCard } from './schedule-card'
import { WaitingApprovalNote } from './waiting-approval'
import { RunStatusBadge } from './run-status-badge'
import { AlwaysOnCard } from './always-on-card'
import { AccessCard } from './access-card'
import { AssistantMarkdown, preloadMarkdown } from '@/components/hosted-chat/assistant-markdown'
import { modelsApi } from '@/lib/models-api'
import { answerAndSettle, invokeAndSettle, runOutcome } from '@/lib/agent-run'
import { useNavigate } from 'react-router-dom'
import { UnverifiedNote } from './verify-step'
import { inputSchemaOf, messageInput } from '../step-values'
import type { Agent, AgentExecution, AgentRun, AgentVersionSnapshot, AgentAuditEntry } from '@/types'
import { runNumbers } from '@/lib/agent-run-numbers'

interface OverviewTabProps {
  agent: Agent
  executions: AgentExecution[]
  executionsError: Error | null
  /**
   * The executions query lives on the agent detail page, so the retry has to
   * be handed down. Without it the error state can only report, not recover.
   */
  onRetryExecutions?: () => void
  /** Autonomous runs, listed under Recent runs with the executions. */
  runs?: AgentRun[]
  versions: AgentVersionSnapshot[]
  entityVersions: Array<{
    id: number
    itemType: string
    itemId: string
    event: string
    owner: string
    object: Record<string, any>
    timestamp: string
  }>
  auditLog: AgentAuditEntry[]
  webhookUrl: string
  setWebhookUrl: (url: string) => void
  /** Opens the Runs tab: "See all runs" under Recent runs. */
  onShowAllRuns?: () => void
}

type RecentRunRow =
  | { kind: 'execution'; id: string; status: string; executionTime: number; totalCost: number; totalTokens: number; createdAt: string; exec: AgentExecution }
  | { kind: 'run'; id: string; status: string; executionTime: number; totalCost: number; totalTokens: number; createdAt: string; run: AgentRun }

const RECENT_RUNS_MAX = 20
/** How many of them the overview lists; the rest are a click away on Runs. */
export const OVERVIEW_RECENT_RUNS = 5

/** An agent's executions and autonomous runs as one list, newest first. */
export function recentRunRows(executions: AgentExecution[], runs: AgentRun[]): RecentRunRow[] {
  const rows: RecentRunRow[] = [
    ...executions.map((exec) => ({
      kind: 'execution' as const, id: exec.id, status: exec.status, executionTime: exec.executionTime,
      totalCost: exec.totalCost, totalTokens: exec.totalTokens, createdAt: exec.createdAt, exec,
    })),
    ...runs.map((run) => ({
      kind: 'run' as const, id: run.id, status: run.status, executionTime: run.executionTime,
      totalCost: run.totalCost, totalTokens: run.totalTokens, createdAt: run.createdAt, run,
    })),
  ]
  return rows
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, RECENT_RUNS_MAX)
}

/**
 * The models that answered an autonomous run's calls, as its steps recorded
 * them: a step a child run stands behind (an explorer's) lists every model
 * that child used.
 */
export function runModels(run: AgentRun): string[] {
  const models = (run.steps ?? []).flatMap((s) => {
    const out = s.output as any
    return [out?.model, ...(Array.isArray(out?.models) ? out.models : [])]
  }).filter((m): m is string => typeof m === 'string' && !!m)
  return [...new Set(models)]
}

/**
 * The answer as Try it renders it. A text answer is markdown; a structured
 * one (a workflow's Output step can hand back an object) is shown as a JSON
 * block, so its lines and indentation stay as they are.
 */
export function tryItAnswer(run: any, text: string | undefined): string {
  const raw = run?.output
  if (raw !== null && raw !== undefined && typeof raw !== 'string') return '```json\n' + (text ?? '') + '\n```'
  return text ?? ''
}

/**
 * An answer long enough that it scrolls inside its box: Try it offers "Show
 * all" for it. The box grows to most of the screen before it scrolls.
 */
export function isLongAnswer(text: string): boolean {
  return text.length > 1500 || text.split('\n').length > 25
}
export function OverviewTab({
  agent,
  executions,
  executionsError,
  onRetryExecutions,
  runs = [],
  versions,
  entityVersions,
  auditLog,
  webhookUrl,
  setWebhookUrl,
  onShowAllRuns,
}: OverviewTabProps) {
  const queryClient = useQueryClient()
  // Card names for the routing column: attribution carries card ids only.
  const { data: catalogCards } = useQuery({ queryKey: ['models', 'names'], queryFn: () => modelsApi.list(), staleTime: 5 * 60 * 1000 })
  const cardNames = React.useMemo(() => {
    const names: Record<string, string> = {}
    for (const card of catalogCards ?? []) names[card.id] = card.name || card.vendorModelId
    return names
  }, [catalogCards])
  // Recent runs: a workflow agent's executions and an autonomous agent's
  // runs are kept apart, but both are this agent's runs. Newest first.
  const recentRuns = React.useMemo(() => recentRunRows(executions, runs), [executions, runs])
  const { success, error: errorNotif } = useNotifications()
  const navigate = useNavigate()

  const [testInput, setTestInput] = useState('')
  // What was sent: shown above the answer after the box clears.
  const [testQuestion, setTestQuestion] = useState<string | null>(null)
  // A run that stopped on a question (ask_user): the next message answers it.
  const [testWaiting, setTestWaiting] = useState<{ runId: string } | null>(null)
  // What the agent asked and what was answered after the first message.
  const [testThread, setTestThread] = useState<Array<{ from: 'agent' | 'you'; text: string }>>([])
  const [testOutput, setTestOutput] = useState<string | null>(null)
  // The run Try it made, for its verdict.
  const [testRun, setTestRun] = useState<unknown>(null)
  const [outputExpanded, setOutputExpanded] = useState(false)
  const [testError, setTestError] = useState<string | null>(null)
  const [testLoading, setTestLoading] = useState(false)
  const [webhookSaving, setWebhookSaving] = useState(false)
  const [rollbackIndex, setRollbackIndex] = useState<number | null>(null)
  const [expandedVersionId, setExpandedVersionId] = useState<number | null>(null)

  // A webhook URL edited but not saved asks before a navigation throws it
  // away. Saving refetches the agent, which brings the field and the saved
  // value back in line. The schedule is edited on its own page.
  const webhookDirty = !webhookSaving && webhookUrl !== (agent.webhookUrl || '')
  const guard = useLeaveGuard(webhookDirty)
  // The Recent Runs empty state sends the user to Try It rather than telling
  // them to go find it; the input is the only way to start a run from here.
  const testInputRef = React.useRef<HTMLTextAreaElement>(null)
  // Files for an autonomous run (a contract to review), as a chat channel
  // takes them: each is uploaded when picked and the message names them by
  // id. An answer to a question the run asked carries none.
  const uploadFile = React.useCallback((file: File) => filesApi.upload(file, agent.id), [agent.id])
  const attachments = useChatAttachments(uploadFile)
  const canAttach = agent.mode === 'autonomous' && !testWaiting
  const canSend = !!testInput.trim() && !testLoading && !(canAttach && attachments.uploading)

  // Rollback mutation (inline, matching original)
  const handleRollback = async (versionIndex: number) => {
    try {
      await agentsApi.rollback(agent.id, versionIndex)
      success('Rolled back', 'Agent has been rolled back to the selected version.')
      queryClient.invalidateQueries({ queryKey: ['agent', agent.id] })
      queryClient.invalidateQueries({ queryKey: ['agent-versions', agent.id] })
      // The Change History panel reads this key, not ['agent-versions'].
      queryClient.invalidateQueries({ queryKey: ['entity-versions', 'Agent', agent.id] })
      queryClient.invalidateQueries({ queryKey: ['agent-audit-log', agent.id] })
      setRollbackIndex(null)
    } catch (err: any) {
      errorNotif('Rollback Failed', getApiErrorMessage(err, 'Failed to rollback'))
    }
  }

  // A run settled: its answer, the question it waits on, or why there is none.
  const showSettled = (run: any) => {
    const outcome = runOutcome(run)
    if (outcome.question && typeof run?.id === 'string') {
      setTestWaiting({ runId: run.id })
      setTestThread((turns) => [...turns, { from: 'agent', text: outcome.question as string }])
    } else if (outcome.question) {
      setTestError('The run is waiting for someone. Open it on the Runs tab.')
    } else if (outcome.error) setTestError(outcome.error)
    else setTestOutput(tryItAnswer(run, outcome.output))
    setTestRun(run)
    setTestInput('')
  }

  const handleTest = () => {
    const message = testInput
    setTestLoading(true)
    // The answer renders as markdown the moment it arrives, not as raw text while the renderer loads.
    preloadMarkdown()
    setTestOutput(null)
    setTestRun(null)
    setTestError(null)
    setOutputExpanded(false)
    let settled: Promise<any>
    if (testWaiting) {
      // The run asked a question: this message answers it, and the same
      // run carries on (the Runs tab's answer endpoint).
      setTestThread((turns) => [...turns, { from: 'you', text: message }])
      setTestInput('')
      const { runId } = testWaiting
      setTestWaiting(null)
      settled = answerAndSettle(agent.id, runId, message)
    } else {
      const files = canAttach ? attachments.readyIds : []
      const names = canAttach ? attachments.readyNames : []
      setTestQuestion([message, ...names.map((name) => `[Attachment: ${name}]`)].join('\n\n'))
      setTestThread([])
      // The message goes in the field the agent's input step declares (an
      // agent that starts with "invoices" is given {invoices}, not {message}).
      const input = messageInput(agent.mode === 'autonomous' ? undefined : inputSchemaOf(agent.pipeline?.nodes as any), message)
      // An autonomous run is answered while it is still going; wait for it.
      settled = invokeAndSettle(agent.id, input, {
        // The run page says "Started from: Try it".
        source: 'try_it',
        // Listed, and counted in the header, from the moment it starts.
        onStarted: () => {
          queryClient.invalidateQueries({ queryKey: ['agent-runs', agent.id] })
          queryClient.invalidateQueries({ queryKey: ['agent', agent.id] })
          // Sent: the files go with this run, not the next message.
          if (files.length) attachments.clear()
        },
        ...(files.length ? { attachments: files } : {}),
      })
    }
    settled
      .then(showSettled)
      .catch((err: unknown) => {
        const msg = getApiErrorMessage(err, 'The run failed')
        setTestError(msg)
        errorNotif('Run failed', msg)
      })
      .finally(() => {
        setTestLoading(false)
        // The run Try it made belongs in Recent runs and on the Runs tab now,
        // not after a reload: both read these keys.
        for (const key of ['agent-runs', 'agent-executions', 'agent', 'agent-latest-run']) {
          queryClient.invalidateQueries({ queryKey: [key, agent.id] })
        }
        queryClient.invalidateQueries({ queryKey: ['agents'] })
      })
  }

  return (
    <>
      {/* Models & Verification — the autonomous multi-LLM story */}
      {agent.mode === 'autonomous' && <AgentConfigPanel agent={agent} />}
      {/* Try it gets the full width, so its chat reads like a chat; the
          Integration snippets sit below it. */}
      <div className="grid gap-6">
        {/* Try It */}
        <Card data-testid="try-it-card">
          <CardHeader>
            <CardTitle className="text-base">Try it</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              {/* Files for the next message (autonomous agents): uploaded as picked, sent by id. */}
              {canAttach && <AttachmentChips items={attachments.items} onRemove={attachments.remove} />}
              {/* The chat composer's keys: Enter sends, Shift+Enter is a new line. */}
              <Form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (canSend) handleTest()
                }}
              >
                {canAttach && <AttachButton onFiles={attachments.add} disabled={testLoading || attachments.full} />}
                <Textarea
                  ref={testInputRef}
                  aria-label="Message"
                  placeholder={testWaiting ? 'Type your answer...' : 'Type a message to test this agent...'}
                  value={testInput}
                  onChange={(e) => setTestInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      if (canSend) handleTest()
                    }
                  }}
                  disabled={testLoading}
                  rows={2}
                  className="min-h-[44px] max-h-[200px] resize-y"
                />
                <Button
                  type="submit"
                  className="self-end"
                  disabled={!canSend}
                  aria-label="Run test"
                >
                  {testLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                </Button>
              </Form>
              <p className="text-xs text-muted-foreground">Enter to send · Shift+Enter for newline</p>
              {/* The question stays above its answer once the box is cleared. */}
              {testQuestion && (
                <div data-testid="try-it-question" className="rounded-lg border p-3 text-sm">
                  <p className="mb-1 text-xs font-medium text-muted-foreground">You asked</p>
                  <p className="whitespace-pre-wrap break-words">{testQuestion}</p>
                </div>
              )}
              {/* What the agent asked while the run went on, and what was answered. */}
              {testThread.map((turn, i) =>
                turn.from === 'agent' ? (
                  <div key={i} data-testid="try-it-agent-question" className="bg-muted rounded-lg p-3 text-sm">
                    <p className="mb-1 text-xs font-medium text-muted-foreground">The agent asks</p>
                    <AssistantMarkdown>{turn.text}</AssistantMarkdown>
                  </div>
                ) : (
                  <div key={i} data-testid="try-it-your-answer" className="rounded-lg border p-3 text-sm">
                    <p className="mb-1 text-xs font-medium text-muted-foreground">You answered</p>
                    <p className="whitespace-pre-wrap break-words">{turn.text}</p>
                  </div>
                ),
              )}
              {testWaiting && !testLoading && (
                <p className="text-xs text-muted-foreground">The run waits for your answer. Type it above; the run carries on.</p>
              )}
              {testError && (
                <div role="alert" className="bg-destructive/10 text-destructive rounded-lg p-3 text-sm whitespace-pre-wrap">
                  {testError}
                </div>
              )}
              {testOutput && (
                <div className="space-y-1">
                  <UnverifiedNote run={testRun} />
                  <div
                    role="status"
                    aria-live="polite"
                    data-testid="try-it-answer"
                    className={`bg-muted rounded-lg p-3 text-sm overflow-auto ${outputExpanded ? '' : 'max-h-[60vh]'}`}
                  >
                    <AssistantMarkdown>{testOutput}</AssistantMarkdown>
                  </div>
                  {isLongAnswer(testOutput) && (
                    <Button variant="link" size="sm" className="h-auto px-0" onClick={() => setOutputExpanded((v) => !v)}>
                      {outputExpanded ? 'Show less' : 'Show all'}
                    </Button>
                  )}
                </div>
              )}
              {!testOutput && !testError && !testQuestion && !testThread.length && (
                <p className="text-xs text-muted-foreground">Send a message to run this agent and see the response.</p>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Integration */}
        <IntegrationSnippets agent={agent} />
      </div>

      {/* Webhook + Schedule */}
      <div className="grid gap-6 md:grid-cols-2">
        {/* Webhook */}
        <Card>
          <CardHeader className="pb-3">
            <div className="flex items-center gap-2">
              <Webhook className="h-4 w-4 text-muted-foreground" />
              <CardTitle className="text-base">Webhook</CardTitle>
            </div>
            <CardDescription className="text-xs">
              Receive a POST notification when this agent finishes executing
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="space-y-3">
              <div>
                <Label htmlFor="webhook-url">Webhook URL</Label>
                <Input
                  id="webhook-url"
                  placeholder="https://example.com/webhook"
                  value={webhookUrl}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setWebhookUrl(e.target.value)}
                  className="mt-1"
                />
              </div>
              <Button
                size="sm"
                disabled={webhookSaving}
                onClick={async () => {
                  setWebhookSaving(true)
                  try {
                    await agentsApi.update(agent.id, { webhookUrl: webhookUrl || null })
                    queryClient.invalidateQueries({ queryKey: ['agent', agent.id] })
                    success('Saved', 'Webhook URL updated.')
                  } catch (err: any) {
                    errorNotif('Failed', getApiErrorMessage(err, 'Failed to save webhook URL'))
                  } finally {
                    setWebhookSaving(false)
                  }
                }}
              >
                {webhookSaving ? <Loader2 className="h-4 w-4 animate-spin mr-2" /> : <Save className="h-4 w-4 mr-2" />}
                Save
              </Button>
            </div>
          </CardContent>
        </Card>

        {/* Schedule */}
        <ScheduleCard agent={agent} />

        {/* Always on: autonomous agents only */}
        {agent.mode === 'autonomous' && <AlwaysOnCard agentId={agent.id} />}

        {/* What it may use when someone other than its owner writes to it */}
        <AccessCard agentId={agent.id} />
      </div>

      {/* Recent Runs */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent runs</CardTitle>
        </CardHeader>
        <CardContent>
          {executionsError ? (
            // The shared error state, so a failed read looks like a failed
            // read everywhere and carries a retry instead of a dead sentence.
            <QueryError error={executionsError} onRetry={onRetryExecutions} title="Couldn't load recent runs" />
          ) : recentRuns.length === 0 ? (
            <EmptyState
              icon={Play}
              title="No runs yet"
              description="Every time this agent runs — from Try It, the Run button, a webhook or a schedule — it is recorded here."
              action={
                <Button
                  onClick={() => {
                    testInputRef.current?.scrollIntoView?.({ block: 'center' })
                    testInputRef.current?.focus()
                  }}
                >
                  <Play className="h-4 w-4 mr-2" />
                  Run this agent
                </Button>
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Status</TableHead>
                    <TableHead>Model</TableHead>
                    <TableHead>Duration</TableHead>
                    <TableHead>Cost</TableHead>
                    <TableHead>Tokens</TableHead>
                    <TableHead>Started</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {recentRuns.slice(0, OVERVIEW_RECENT_RUNS).map((row) => (
                    // A row opens its run on the Runs tab, workflow runs and autonomous runs alike.
                    <TableRow
                      key={`${row.kind}-${row.id}`}
                      data-testid={`recent-run-${row.id}`}
                      className="cursor-pointer hover:bg-muted/50"
                      tabIndex={0}
                      aria-label={`Open the run of ${formatDateTime(row.createdAt)}`}
                      onClick={() => navigate(`/agents/${agent.id}/runs/${row.id}`)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          navigate(`/agents/${agent.id}/runs/${row.id}`)
                        }
                      }}
                    >
                      <TableCell>
                        <RunStatusBadge status={row.status} />
                        <UnverifiedNote run={row.kind === 'run' ? row.run : row.exec} compact />
                        <DeliveryNote outcome={(row.kind === 'run' ? row.run.metadata : row.exec.metadata)?.channelDelivery} />
                        <WaitingApprovalNote run={(row.kind === 'run' ? row.run : row.exec) as { status: string; error?: string | null }} />
                      </TableCell>
                      {/* A model id never breaks mid-name: on a phone the table scrolls instead. */}
                      <TableCell className="max-w-[320px] whitespace-nowrap">
                        {row.kind === 'execution' ? (
                          <ExecutionRouting nodeResults={row.exec.nodeResults} cardNames={cardNames} />
                        ) : (
                          <span className="text-sm">{runModels(row.run).join(', ') || '--'}</span>
                        )}
                      </TableCell>
                      <TableCell className="text-sm">
                        {formatDuration(row.executionTime)}
                      </TableCell>
                      <TableCell className="text-sm" title={costTitle(row.totalCost)}>
                        {formatCosts(row.kind === 'run' ? row.run.costs : row.exec.costs, row.totalCost)}
                      </TableCell>
                      <TableCell className="text-sm">
                        {row.totalTokens > 0 ? row.totalTokens.toLocaleString() : '--'}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {formatDateTime(row.createdAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {recentRuns.length > OVERVIEW_RECENT_RUNS && (
                <div className="mt-3 flex justify-end">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => (onShowAllRuns ? onShowAllRuns() : navigate(`/agents/${agent.id}?tab=runs`))}
                  >
                    See all runs
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Pipeline, versions, change history and audit log: closed until
          asked for, so the overview stays a screen or two on a phone. */}
      <Disclosure
        title="History"
        summary={<span className="text-xs font-normal text-muted-foreground">Versions, changes and the audit log</span>}
        testId="overview-history"
      >
      <div className="space-y-4">
      {/* Cost Estimate & Version Info */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Pipeline Info -- hidden for autonomous agents */}
        {agent.mode !== 'autonomous' && (
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center gap-2">
              <Calculator className="h-4 w-4 text-muted-foreground" />
              <CardTitle className="text-base">Pipeline</CardTitle>
            </div>
          </CardHeader>
          <CardContent>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Nodes</span>
                <span className="font-medium">{agent.pipeline?.nodes?.length || 0}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Edges</span>
                <span className="font-medium">{agent.pipeline?.edges?.length || 0}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Model calls</span>
                <span className="font-medium">{(agent.pipeline?.nodes || []).filter((n: any) => n.type === 'llm_call').length}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Tool calls</span>
                <span className="font-medium">{(agent.pipeline?.nodes || []).filter((n: any) => n.type === 'tool_call').length}</span>
              </div>
              {runNumbers(agent).runs > 0 && (
                <div className="flex justify-between pt-1 border-t">
                  <span className="text-muted-foreground">Avg cost per run</span>
                  <span className="font-medium" title={costTitle(runNumbers(agent).totalCost / runNumbers(agent).runs)}>
                    {formatCost(runNumbers(agent).totalCost / runNumbers(agent).runs)}
                  </span>
                </div>
              )}
            </div>
          </CardContent>
        </Card>
        )}

        {/* Pipeline Version History -- hidden for autonomous agents */}
        {agent.mode !== 'autonomous' && (
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center gap-2">
              <History className="h-4 w-4 text-muted-foreground" />
              <CardTitle className="text-base">Pipeline versions</CardTitle>
            </div>
            <CardDescription className="text-xs">
              Current: v{agent.version}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {versions.length === 0 ? (
              <EmptyState
                icon={History}
                title="No version snapshots yet"
                description="A snapshot is saved automatically every time you update the pipeline, and you can roll back to any of them."
                className="py-6"
              />
            ) : (
              <div className="space-y-2 max-h-[200px] overflow-y-auto">
                {versions.map((v, index) => (
                  <div key={index} className="flex items-center justify-between text-sm p-2 rounded-md bg-muted">
                    <div className="min-w-0">
                      <div className="font-medium text-xs">v{v.version}</div>
                      <div className="text-xs text-muted-foreground truncate">{v.changelog}</div>
                      <div className="text-[10px] text-muted-foreground">
                        {v.savedAt ? formatDateTime(v.savedAt) : ''}
                      </div>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="shrink-0 text-xs"
                      onClick={() => setRollbackIndex(index)}
                    >
                      <RotateCcw className="h-3 w-3 mr-1" />
                      Rollback
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
        )}

        {/* Entity Change History (typeorm-versions) */}
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-muted-foreground" />
              <CardTitle className="text-base">Change history</CardTitle>
            </div>
            <CardDescription className="text-xs">
              All changes tracked automatically
            </CardDescription>
          </CardHeader>
          <CardContent>
            {entityVersions.length === 0 ? (
              <EmptyState
                icon={Clock}
                title="No changes recorded yet"
                description="Every edit to this agent is tracked automatically and shows up here."
                className="py-6"
              />
            ) : (
              <div className="space-y-1 max-h-[300px] overflow-y-auto">
                {entityVersions.map((ev, index) => {
                  const prevVersion = index < entityVersions.length - 1 ? entityVersions[index + 1] : null
                  const isExpanded = expandedVersionId === ev.id
                  const eventLabel = ev.event === 'INSERT' ? 'Created' : ev.event === 'UPDATE' ? 'Updated' : 'Deleted'
                  const changes = prevVersion ? diffObjects(prevVersion.object || {}, ev.object || {}) : []

                  return (
                    <div key={ev.id} className="border rounded-md">
                      <button
                        className="w-full flex items-center justify-between text-sm p-2 hover:bg-muted/50 transition-colors"
                        onClick={() => setExpandedVersionId(isExpanded ? null : ev.id)}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <Badge variant={ev.event === 'INSERT' ? 'default' : ev.event === 'UPDATE' ? 'secondary' : 'destructive'} className="text-[10px] px-1.5 py-0">
                            {eventLabel}
                          </Badge>
                          <span className="text-xs text-muted-foreground truncate">
                            {ev.owner && ev.owner !== 'system' ? ev.owner : 'system'}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="text-[10px] text-muted-foreground">
                            {formatRelativeTime(ev.timestamp)}
                          </span>
                          {ev.event === 'UPDATE' && changes.length > 0 && (
                            isExpanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />
                          )}
                        </div>
                      </button>
                      {isExpanded && ev.event === 'UPDATE' && changes.length > 0 && (
                        <div className="px-2 pb-2 border-t">
                          <div className="space-y-1 mt-1">
                            {changes.map((change, ci) => (
                              <div key={ci} className="text-[11px] font-mono bg-muted rounded px-2 py-1">
                                <span className="text-muted-foreground">{change.field}:</span>{' '}
                                <span className="text-danger line-through">{formatDiffValue(change.from)}</span>{' '}
                                <span className="text-success">{formatDiffValue(change.to)}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      {isExpanded && ev.event === 'INSERT' && (
                        <div className="px-2 pb-2 border-t">
                          <p className="text-[11px] text-muted-foreground mt-1">Entity created</p>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Audit Log */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-muted-foreground" />
            <CardTitle className="text-base">Audit log</CardTitle>
          </div>
          <CardDescription className="text-xs">
            History of changes made to this agent
          </CardDescription>
        </CardHeader>
        <CardContent>
          {auditLog.length === 0 ? (
            <EmptyState
              icon={History}
              title="No audit entries yet"
              description="Activating, editing or rolling back this agent is recorded here."
              className="py-6"
            />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Timestamp</TableHead>
                    <TableHead>Action</TableHead>
                    <TableHead>User</TableHead>
                    <TableHead>Details</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {[...auditLog].reverse().map((entry, index) => (
                    <TableRow key={index}>
                      <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                        {formatDateTime(entry.timestamp)}
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="text-xs">
                          {entry.action.replace(/_/g, ' ')}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground font-mono">
                        {entry.userId?.slice(0, 8) || '--'}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground max-w-[200px] truncate">
                        {entry.details ? JSON.stringify(entry.details) : '--'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
      </div>
      </Disclosure>

      {/* Rollback Confirmation */}
      <AlertDialog open={rollbackIndex !== null} onOpenChange={(open) => { if (!open) setRollbackIndex(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Rollback to this version?</AlertDialogTitle>
            <AlertDialogDescription>
              This will replace the current pipeline with the one from version
              {rollbackIndex !== null && versions[rollbackIndex] ? ` v${versions[rollbackIndex].version}` : ''}.
              The current pipeline state will be preserved in the version history.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (rollbackIndex !== null) {
                  handleRollback(rollbackIndex)
                }
              }}
            >
              Rollback
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {guard.element}
    </>
  )
}
