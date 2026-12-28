import { useEffect, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { Disclosure } from '@/components/ui/disclosure'
import { AssistantMarkdown } from '@/components/hosted-chat/assistant-markdown'
import { getApiErrorMessage } from '@/lib/api-error'
import { pluralized } from '@/lib/utils'
import {
  hostedChatApi,
  openSignUpPage,
  type AgentSetup,
  type RecordedRun,
  type VisitorSettingField,
  type VisitorSettings,
} from '@/lib/hosted-chat'

/**
 * What a web chat shows besides the conversation, each only when its owner
 * turned it on: a recorded test run first, the settings a visitor keeps for
 * themselves, and how the agent is set up. See web-chat-extras.ts on the
 * backend.
 */

/** "28 Dec 2026, 14:02" in the visitor's own clock. */
export function recordedAt(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function compact(value: unknown): string {
  if (value === null || value === undefined) return ''
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * A finished run of the agent, labelled as recorded with its time and
 * input. Never written as if it answered the visitor; a failed run shows
 * its error.
 */
export function RecordedRunCard({ slug }: { slug: string }) {
  const { data: run, isLoading, isError } = useQuery({
    queryKey: ['hosted-chat-recorded-run', slug],
    queryFn: () => hostedChatApi.recordedRun(slug),
    retry: false,
  })
  if (isLoading) return null
  if (isError) {
    return (
      <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        The recorded test run could not be loaded.
      </p>
    )
  }
  if (!run) return null
  return <RecordedRunView run={run} />
}

export function RecordedRunView({ run }: { run: RecordedRun }) {
  return (
    <section aria-label="Recorded test run" className="w-full rounded-xl border bg-card p-4 text-left shadow-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="rounded-sm bg-secondary px-2 py-0.5 font-semibold text-secondary-foreground">Recorded test run</span>
        <span className="text-muted-foreground">{recordedAt(run.ranAt)}</span>
        <span className="text-muted-foreground">· saved earlier, not an answer to you</span>
      </div>
      <dl className="mt-3 space-y-3 text-sm">
        <div>
          <dt className="text-xs font-medium text-muted-foreground">Input</dt>
          <dd className="mt-1 whitespace-pre-wrap rounded-md bg-muted/60 px-3 py-2">{run.input}</dd>
        </div>
        {run.toolCalls.length > 0 && (
          <div>
            <dt className="text-xs font-medium text-muted-foreground">Tool calls</dt>
            <dd className="mt-1 space-y-1">
              {run.toolCalls.map((call, i) => (
                <div key={i} className="rounded-md bg-muted/60 px-3 py-2 font-mono text-xs break-words">
                  <span className="font-semibold">{call.tool}</span>({compact(call.arguments)})
                  {call.error ? (
                    <span className="text-destructive"> failed: {call.error}</span>
                  ) : (
                    <span className="text-muted-foreground"> → {compact(call.result)}</span>
                  )}
                </div>
              ))}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-xs font-medium text-muted-foreground">{run.status === 'failed' ? 'Error' : 'Answer'}</dt>
          <dd className="mt-1">
            {run.status === 'failed' ? (
              <p className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive">{run.error}</p>
            ) : (
              <div className="prose-sm">
                <AssistantMarkdown>{run.answer ?? ''}</AssistantMarkdown>
              </div>
            )}
          </dd>
        </div>
      </dl>
    </section>
  )
}

/** The first sentence of an answer: its verdict ("You make it, with 10 minutes to spare."). */
export function firstSentence(text: string | null | undefined): string {
  const line = (text ?? '').replace(/[*_`#>]/g, '').trim().split('\n')[0] ?? ''
  const match = /^.*?[.!?](?=\s|$)/.exec(line)
  return (match ? match[0] : line).trim()
}

/**
 * The visitor's settings as the recorded run used them: the numbers its
 * tool calls were given under the keys the visitor may set
 * ("Your travel time from the airport: 30 minutes").
 */
export function recordedSettingsText(run: RecordedRun, fields: VisitorSettingField[]): string {
  const used: string[] = []
  for (const field of fields) {
    for (const call of run.toolCalls) {
      const value = (call.arguments as Record<string, unknown> | null)?.[field.key]
      if (typeof value === 'number') {
        used.push(fieldText(field, value))
        break
      }
    }
  }
  return used.join(' · ')
}

/**
 * Above a conversation that asks the recorded question again (what "Save and
 * check again" sends): the recorded answer in one line, with the settings it
 * ran under, so the visitor sees before and after one above the other.
 * Nothing for any other conversation.
 */
export function RecordedRunBefore({ slug, firstMessage }: { slug: string; firstMessage: string | undefined }) {
  const { data: run } = useQuery({
    queryKey: ['hosted-chat-recorded-run', slug],
    queryFn: () => hostedChatApi.recordedRun(slug),
    retry: false,
  })
  const { data: settings } = useQuery({
    queryKey: ['hosted-chat-settings', slug],
    queryFn: () => hostedChatApi.settings(slug),
    retry: false,
  })
  if (!run || run.status !== 'completed' || !firstMessage || firstMessage.trim() !== run.input.trim()) return null
  const used = recordedSettingsText(run, settings?.fields ?? [])
  return (
    <section aria-label="Before: recorded test run" className="rounded-xl border border-dashed bg-muted/40 px-4 py-3 text-left text-sm">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span className="rounded-sm bg-secondary px-2 py-0.5 font-semibold text-secondary-foreground">Before</span>
        <span>Recorded test run, {recordedAt(run.ranAt)}</span>
        {used && <span>· {used}</span>}
      </div>
      <p className="mt-1.5 font-medium">{firstSentence(run.answer)}</p>
    </section>
  )
}

/**
 * Sign up and get your own copy of the agent behind this chat. The link
 * carries a sealed token of this visitor's settings (template-handoff.ts on
 * the backend), fetched fresh on click so a change made just before counts.
 * Nothing when the chat's agent was not made from a template.
 */
export function TemplateStartLink({ slug, label }: { slug: string; label: string }) {
  const { data, refetch } = useQuery({
    queryKey: ['hosted-chat-handoff', slug],
    queryFn: () => hostedChatApi.handoff(slug),
    retry: false,
    staleTime: Infinity,
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!data?.signUpUrl) return null
  const go = async () => {
    setBusy(true)
    setError(null)
    try {
      const fresh = (await refetch()).data
      if (!fresh?.signUpUrl) throw new Error('no sign-up link')
      openSignUpPage(fresh.signUpUrl)
    } catch (err) {
      setError(getApiErrorMessage(err, 'Sign-up could not be opened. Please try again.'))
      setBusy(false)
    }
  }
  return (
    <div>
      <Button type="button" disabled={busy} onClick={() => void go()} style={{ background: 'var(--tenant)', color: 'var(--on-tenant)' }}>
        {busy ? <LoadingSpinner className="h-4 w-4" /> : `${label} →`}
      </Button>
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

function fieldText(field: VisitorSettingField, value: number): string {
  return `${field.label}: ${value}${field.unit ? ` ${field.unit}` : ''}`
}

/**
 * The numbers this visitor keeps for themselves. Saved on the server with
 * the visitor, so they hold after the page is closed and for every later
 * message. `compact` shows one line with a Change button, for under a
 * conversation.
 */
export function VisitorSettingsPanel({
  slug,
  compact = false,
  onRetry,
}: {
  slug: string
  compact?: boolean
  /** After a save, ask the recorded question again under the new rule. */
  onRetry?: () => void
}) {
  const queryClient = useQueryClient()
  const { data, isLoading, isError } = useQuery({
    queryKey: ['hosted-chat-settings', slug],
    queryFn: () => hostedChatApi.settings(slug),
    retry: false,
  })
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState(!compact)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    if (!data) return
    setDraft(Object.fromEntries(data.fields.map((f) => [f.key, String(data.values[f.key] ?? f.default)])))
  }, [data])

  if (isLoading) return null
  if (isError) {
    return (
      <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
        Your settings could not be loaded.
      </p>
    )
  }
  if (!data || data.fields.length === 0) return null

  const summary = data.fields.map((f) => fieldText(f, data.values[f.key])).join(' · ')

  const save = async () => {
    setError(null)
    setSaved(false)
    const values: Record<string, number> = {}
    for (const f of data.fields) {
      const n = Number(draft[f.key])
      if (draft[f.key] === undefined || draft[f.key].trim() === '' || !Number.isFinite(n)) {
        setError(`${f.label}: enter a number`)
        return
      }
      values[f.key] = n
    }
    setSaving(true)
    try {
      const next: VisitorSettings = await hostedChatApi.saveSettings(slug, values)
      queryClient.setQueryData(['hosted-chat-settings', slug], next)
      setSaved(true)
      if (compact) setEditing(false)
      // The same question again, under the rule just saved: the before and after.
      onRetry?.()
    } catch (err) {
      setError(getApiErrorMessage(err, 'Your settings could not be saved. Please try again.'))
    } finally {
      setSaving(false)
    }
  }

  if (compact && !editing) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-xs" aria-label="Your settings">
        <span className="min-w-0">
          <span className="font-medium">Your settings</span> <span className="text-muted-foreground">{summary}</span>
          {saved && <span className="ml-2 text-success">Saved</span>}
        </span>
        <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setEditing(true)}>
          Change
        </Button>
      </div>
    )
  }

  return (
    <section aria-label="Your settings" className="w-full rounded-xl border bg-card p-4 text-left">
      <h2 className="text-sm font-semibold">Your settings</h2>
      <p className="mt-1 text-xs text-muted-foreground">
        The assistant uses these for every message you send here. They are kept for you and stay when you come back.
      </p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {data.fields.map((f) => (
          <div key={f.key} className="space-y-1">
            <Label htmlFor={`visitor-setting-${f.key}`} className="text-xs">
              {f.label}
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id={`visitor-setting-${f.key}`}
                type="number"
                inputMode="numeric"
                min={f.min}
                max={f.max}
                value={draft[f.key] ?? ''}
                onChange={(e) => {
                  setSaved(false)
                  setDraft((d) => ({ ...d, [f.key]: e.target.value }))
                }}
                className="h-9 w-28"
              />
              {f.unit && <span className="text-xs text-muted-foreground">{f.unit}</span>}
            </div>
          </div>
        ))}
      </div>
      {error && (
        <p role="alert" className="mt-2 text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="mt-3 flex items-center gap-3">
        <Button type="button" size="sm" disabled={saving} onClick={() => void save()}>
          {saving ? <LoadingSpinner className="h-4 w-4" /> : onRetry ? 'Save and check again' : 'Save'}
        </Button>
        {compact && (
          <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(false)}>
            Cancel
          </Button>
        )}
        {saved && <span className="text-xs text-success">Saved. Your next message uses it.</span>}
      </div>
    </section>
  )
}

function SetupSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</h3>
      <div className="mt-1 text-sm">{children}</div>
    </div>
  )
}

const MEMORY_WHOSE: Record<string, string> = { person: 'each person their own', agent: 'the agent alone', shared: 'shared across the organization' }

/** How the agent is set up, inline on the page (never a dialog). */
export function AgentSetupPanel({ slug, onClose }: { slug: string; onClose: () => void }) {
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['hosted-chat-setup', slug],
    queryFn: () => hostedChatApi.setup(slug),
    retry: false,
  })
  return (
    <section aria-label="How this assistant is set up" className="my-4 w-full rounded-xl border bg-card p-4 text-left">
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-sm font-semibold">How this assistant is set up</h2>
        <Button type="button" variant="ghost" size="icon" className="h-7 w-7" aria-label="Close setup" onClick={onClose}>
          <X className="h-4 w-4" />
        </Button>
      </div>
      {isLoading && <LoadingSpinner className="mt-3 h-5 w-5" />}
      {isError && (
        <p role="alert" className="mt-3 text-sm text-destructive">
          {getApiErrorMessage(error, 'The setup could not be loaded.')}
        </p>
      )}
      {data && <SetupBody setup={data} />}
    </section>
  )
}

export function SetupBody({ setup }: { setup: AgentSetup }) {
  const limits = setup.limits
  return (
    <div className="mt-3 space-y-4">
      <SetupSection title="Agent">
        <p>
          <span className="font-medium">{setup.name}</span>
          {setup.description ? <span className="text-muted-foreground"> · {setup.description}</span> : null}
        </p>
        <p className="text-xs text-muted-foreground">{setup.mode === 'autonomous' ? 'Autonomous: it decides its own steps and tool calls.' : 'Workflow: fixed steps.'}</p>
      </SetupSection>
      {setup.instructions && (
        <SetupSection title="Instructions">
          <pre className="whitespace-pre-wrap rounded-md bg-muted/60 px-3 py-2 font-sans text-sm">{setup.instructions}</pre>
        </SetupSection>
      )}
      {setup.personality && (
        <SetupSection title="Personality">
          <pre className="whitespace-pre-wrap rounded-md bg-muted/60 px-3 py-2 font-sans text-sm">{setup.personality}</pre>
        </SetupSection>
      )}
      <SetupSection title="Model">
        {setup.model ? (
          <p>
            {setup.model.model ?? 'Default model'} <span className="text-muted-foreground">via {setup.model.connection}</span>
          </p>
        ) : (
          <p className="text-muted-foreground">Not chosen</p>
        )}
      </SetupSection>
      <SetupSection title={`Tools (${setup.tools.length})`}>
        {setup.tools.length === 0 ? (
          <p className="text-muted-foreground">None</p>
        ) : (
          <div className="space-y-2">
            {setup.tools.map((t) => (
              <Disclosure key={t.name} title={t.name} summary={`${t.kind}${t.description ? ` · ${t.description}` : ''}`}>
                {t.description && <p className="text-sm">{t.description}</p>}
                {t.parameters != null && (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Arguments</p>
                    <pre className="mt-1 overflow-x-auto rounded-md bg-muted/60 px-3 py-2 font-mono text-xs">{JSON.stringify(t.parameters, null, 2)}</pre>
                  </div>
                )}
                {t.code && (
                  <div>
                    <p className="text-xs font-medium text-muted-foreground">Code</p>
                    <pre className="mt-1 overflow-x-auto rounded-md bg-muted/60 px-3 py-2 font-mono text-xs">{t.code}</pre>
                  </div>
                )}
              </Disclosure>
            ))}
          </div>
        )}
      </SetupSection>
      {setup.visitorSettings.length > 0 && (
        <SetupSection title="Settings you can change">
          <ul className="list-disc pl-5">
            {setup.visitorSettings.map((f) => (
              <li key={f.key}>
                {f.label} ({f.key}): {f.min} to {f.max}
                {f.unit ? ` ${f.unit}` : ''}, default {f.default}
              </li>
            ))}
          </ul>
        </SetupSection>
      )}
      <SetupSection title="Memory">
        <p>{setup.memory.enabled ? `On: ${MEMORY_WHOSE[setup.memory.whose] ?? setup.memory.whose}` : 'Off: nothing from your conversations is kept as memory.'}</p>
      </SetupSection>
      <SetupSection title="Limits">
        <ul className="list-disc pl-5">
          {limits.messagesPerHourPerVisitor != null && <li>{pluralized(limits.messagesPerHourPerVisitor, 'message')} an hour per visitor</li>}
          {limits.messagesPerHourPerAddress != null && <li>{pluralized(limits.messagesPerHourPerAddress, 'message')} an hour per network address</li>}
          {limits.costCapPerRunCents != null && <li>At most ${(limits.costCapPerRunCents / 100).toFixed(2)} of model use per answer</li>}
        </ul>
      </SetupSection>
    </div>
  )
}
