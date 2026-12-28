/**
 * Inline panel for running an agent with custom JSON input, opened by the
 * header's "Run" button and rendered in the detail view above the stats.
 * Displays the run's output or the reason it failed, and stays open so
 * the input can be tweaked and run again.
 *
 * Copy here says "run" throughout -- the same word the header button,
 * the Runs tab and the stat cards use. It used to be titled "Invoke
 * Agent" over a "Run Agent" button, reporting an "Invocation Failed".
 */
import React, { useEffect, useRef, useState, type FormEvent } from 'react'
import { Form } from '@/components/ui/form'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Play, Loader2, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { CodeEditor } from '@/components/ui/code-editor'
import { CodeBlock } from '@/components/ui/code-block'

import { invokeAndSettle } from '@/lib/agent-run'
import { filesApi } from '@/lib/api'
import { AttachButton, AttachmentChips, useChatAttachments } from '@/components/hosted-chat/chat-attachments'
import { getApiErrorMessage } from '@/lib/api-error'
import { useNotifications } from '@/store/app'
import type { Agent } from '@/types'
import { useLeaveGuard } from '@/hooks/use-leave-guard'
import { WAITING_APPROVAL, WaitingApprovalBanner, waitingLine } from './waiting-approval'
import { UnverifiedNote } from './verify-step'
import { inputSchemaOf, sampleInput } from '../step-values'

/** The input a run starts with: the fields the agent's input step declares, a message when it declares none. */
export function defaultRunInput(agent: Pick<Agent, 'mode' | 'pipeline'>): string {
  const schema = agent.mode === 'autonomous' ? undefined : inputSchemaOf(agent.pipeline?.nodes as any)
  return JSON.stringify(sampleInput(schema), null, 2)
}

interface RunPanelProps {
  agent: Agent
  onClose: () => void
}

export function RunPanel({ agent, onClose }: RunPanelProps) {
  const queryClient = useQueryClient()
  const { success, info, error: errorNotif } = useNotifications()
  const sectionRef = useRef<HTMLElement>(null)

  const [initialInput] = useState(() => defaultRunInput(agent))
  const [invokeInput, setInvokeInput] = useState(initialInput)
  const [invokeResult, setInvokeResult] = useState<Record<string, unknown> | null>(null)
  // Input edited since the last run (or since the panel opened) asks before
  // a navigation throws it away. Running it, or closing the panel, does not.
  const [lastRunInput, setLastRunInput] = useState(initialInput)
  const guard = useLeaveGuard(invokeInput !== lastRunInput)
  // Files for an autonomous run, uploaded as picked and sent by id (the same
  // control Try it and the hosted chat use).
  const uploadFile = React.useCallback((file: File) => filesApi.upload(file, agent.id), [agent.id])
  const attachments = useChatAttachments(uploadFile)
  const canAttach = agent.mode === 'autonomous'

  // Opened from the header: bring the panel into view on small screens,
  // where it would otherwise start below the fold.
  useEffect(() => {
    sectionRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
  }, [])

  const invokeMutation = useMutation({
    onMutate: () => setInvokeResult(null),
    mutationFn: async () => {
      let input: any
      try {
        input = JSON.parse(invokeInput)
      } catch (err) {
        // Say what is wrong and where: an extra `}` left by the editor's
        // auto-close or text after the JSON is otherwise hard to spot.
        const why = err instanceof Error && err.message ? `: ${err.message}` : ''
        throw new Error(`Invalid JSON input${why}`)
      }
      const files = canAttach ? attachments.readyIds : []
      // An autonomous run is answered while it is still going; wait for it.
      return invokeAndSettle(agent.id, input, {
        // The run page says "Started from: Dashboard" (the header's Run button).
        source: 'manual',
        ...(files.length ? { attachments: files } : {}),
        // Listed, and counted in the header, from the moment it starts.
        onStarted: () => {
          // Sent with this run: a second run needs them attached again.
          if (files.length) attachments.clear()
          queryClient.invalidateQueries({ queryKey: ['agent-runs', agent.id] })
          queryClient.invalidateQueries({ queryKey: ['agent', agent.id] })
        },
      })
    },
    // A run that finishes is not a run that worked. The endpoint answers
    // 200 with `status: 'failed'` and an `error` string in the body, and
    // this used to raise "Execution completed." over it while printing
    // the whole execution row -- ids and nulls included -- as the result.
    onSuccess: async (result: any) => {
      setInvokeResult(result)
      if (result?.status === 'completed') {
        success('Run finished', 'The agent finished this run.')
      } else if (result?.status === WAITING_APPROVAL) {
        info('Waiting for your approval', `${waitingLine(result)} Open Approvals to decide; the run carries on once you do.`)
      } else {
        errorNotif(
          result?.status === 'cancelled' ? 'Run cancelled' : 'Run failed',
          result?.error || 'The agent did not finish this run.',
        )
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['agent-executions', agent.id] }),
        queryClient.invalidateQueries({ queryKey: ['agent-runs', agent.id] }),
        queryClient.invalidateQueries({ queryKey: ['agent', agent.id] }),
        // The list's run count is read from this key, and it went on
        // saying the old number until a reload.
        queryClient.invalidateQueries({ queryKey: ['agents'] }),
        // The run-failure banner at the top of this page reads its own
        // key with a 15s staleTime, so a run that just failed here did
        // not raise the banner until that window passed.
        queryClient.invalidateQueries({ queryKey: ['agent-latest-run', agent.id] }),
      ])
    },
    onError: (err: unknown) => {
      errorNotif('Run failed', getApiErrorMessage(err, 'Failed to start the run'))
    },
  })

  // Waiting for a person in Approvals is neither a failure nor an answer yet.
  const waiting = (invokeResult as any)?.status === WAITING_APPROVAL
  const failed = !!invokeResult && (invokeResult as any).status !== 'completed' && !waiting
  const output = (invokeResult as any)?.output

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (invokeMutation.isPending) return
    setLastRunInput(invokeInput)
    invokeMutation.mutate()
  }

  return (
    <section
      ref={sectionRef}
      aria-labelledby="run-panel-title"
      data-testid="run-panel"
      className="space-y-4 rounded-xl border bg-card p-4 text-card-foreground sm:p-6"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h2 id="run-panel-title" className="text-base font-semibold">Run agent</h2>
          <p className="text-sm text-muted-foreground">
            Provide input JSON to run "{agent.name}".
          </p>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          aria-label="Close run panel"
          onClick={onClose}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      <Form onSubmit={submit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor="invoke-input">Input JSON</Label>
          <CodeEditor
            value={invokeInput}
            onChange={(value) => setInvokeInput(value)}
            language="json"
            height="160px"
          />
        </div>
        {canAttach && (
          <div className="space-y-1.5" data-testid="run-panel-files">
            <div className="flex items-center gap-1">
              <AttachButton onFiles={attachments.add} disabled={invokeMutation.isPending || attachments.full} />
              <span className="text-sm text-muted-foreground">Attach files (up to 5: PDFs, images, text)</span>
            </div>
            <AttachmentChips items={attachments.items} onRemove={attachments.remove} />
          </div>
        )}
        <div className="flex justify-end">
          <Button type="submit" className="w-full sm:w-auto" disabled={invokeMutation.isPending || (canAttach && attachments.uploading)}>
            {invokeMutation.isPending ? (
              <>
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                Running...
              </>
            ) : (
              <>
                <Play className="h-4 w-4 mr-2" />
                Run agent
              </>
            )}
          </Button>
        </div>
      </Form>

      {invokeResult && (
        <div className="space-y-2">
          {/*
            What the agent said, or why it did not say anything --
            the raw execution row is still one click away for
            debugging, but it is no longer the answer.
          */}
          {waiting ? (
            <WaitingApprovalBanner run={invokeResult as { error?: string | null }} />
          ) : failed ? (
            <div role="alert" data-testid="invoke-failed" className="p-3 rounded-md bg-destructive/10 text-destructive text-sm">
              {(invokeResult as any).error || 'The agent did not finish this run.'}
            </div>
          ) : (
            <div role="status" aria-live="polite">
              <Label>Output</Label>
              <UnverifiedNote run={invokeResult} className="mt-1" />
              <div className="mt-1">
                {output === null || output === undefined ? (
                  <p data-testid="invoke-no-output" className="text-sm text-muted-foreground">
                    The run finished without producing any output.
                  </p>
                ) : typeof output === 'string' ? (
                  // An agent's answer is prose. Putting it in a code
                  // editor made a sentence look like a payload.
                  <p
                    data-testid="invoke-output-text"
                    className="whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-3 text-sm"
                  >
                    {output}
                  </p>
                ) : (
                  <CodeBlock value={JSON.stringify(output, null, 2)} language="json" maxHeight="320px" />
                )}
              </div>
            </div>
          )}
          <details>
            <summary className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
              Full run record
            </summary>
            <div className="mt-1">
              <CodeBlock value={JSON.stringify(invokeResult, null, 2)} language="json" maxHeight="320px" />
            </div>
          </details>
        </div>
      )}

      {invokeMutation.isError && (
        <div role="alert" className="p-3 rounded-md bg-destructive/10 text-destructive text-sm">
          {getApiErrorMessage(invokeMutation.error, 'The run failed.')}
        </div>
      )}
      {guard.element}
    </section>
  )
}
