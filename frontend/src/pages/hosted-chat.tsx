import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Form } from '@/components/ui/form'
import { useQuery } from '@tanstack/react-query'
import { ArrowUp, Download, MessageSquarePlus, Menu, MoreHorizontal, Trash2, X } from 'lucide-react'
import { AssistantMarkdown, assistantMarkdownComponents, preloadMarkdown } from '@/components/hosted-chat/assistant-markdown'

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
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Textarea } from '@/components/ui/textarea'
import { LoadingSpinner } from '@/components/ui/loading-spinner'
import { cn } from '@/lib/utils'
import { getApiErrorMessage } from '@/lib/api-error'
import { AttachButton, AttachmentChips, useChatAttachments } from '@/components/hosted-chat/chat-attachments'
import {
  AgentSetupPanel,
  RecordedRunBefore,
  RecordedRunCard,
  TemplateStartLink,
  VisitorSettingsPanel,
} from '@/components/hosted-chat/web-chat-extras'
import { STREAM_RECONNECT_DELAYS_MS } from '@/lib/reconnect'
import {
  disclosureLine,
  downloadBlob,
  hostedChatApi,
  reloadAfterVisitorDeletion,
  TEMPLATE_START_LABEL,
  type HostedChatBranding,
  type HostedChatMessage,
} from '@/lib/hosted-chat'

// An answer renders through AssistantMarkdown, the same renderer as an agent's
// Try it: GitHub-flavoured (tables render as tables), line breaks kept.
export { assistantMarkdownComponents }

/**
 * A tenant's own chat app, served at {slug}.<base domain>.
 *
 * Neutral by default: the tenant's colour and logo carry the page, and
 * almyty appears only as a small mark that the white-label entitlement
 * removes. It should read as their product, not as a page of ours with
 * their logo dropped in, which is why it borrows the design tokens but
 * none of the dashboard chrome.
 */

interface HostedChatPageProps {
  slug: string
}

interface PendingMessage extends HostedChatMessage {
  streaming?: boolean
  /** The reply waits for a person on the team to approve one of its steps. */
  waiting?: 'approval'
}

/** What a visitor reads while a step waits for someone on the team to approve it. */
export const WAITING_FOR_APPROVAL = 'Waiting for a person on the team to approve this step.'
/** The approval a reply waited on was turned down; the reply stops there. */
export const APPROVAL_REJECTED = 'A person on the team turned down this step, so the assistant stopped here.'
/** Nobody decided in time; the reply stops there. */
export const APPROVAL_EXPIRED = 'Nobody on the team approved this step in time, so the assistant stopped here.'

type VisitorAction = 'export' | 'conversation' | 'visitor'

/** Contrasting foreground for an arbitrary tenant colour. */
function readableOn(hex: string): string {
  const value = hex.replace('#', '')
  const full =
    value.length === 3
      ? value
          .split('')
          .map((c) => c + c)
          .join('')
      : value
  const r = parseInt(full.slice(0, 2), 16)
  const g = parseInt(full.slice(2, 4), 16)
  const b = parseInt(full.slice(4, 6), 16)
  // Rec. 709 luma: a tenant picking a pale brand colour still gets
  // readable text rather than white-on-yellow.
  const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255
  return luma > 0.6 ? '#18181b' : '#ffffff'
}

/** What the API may send a visitor back with after a sign-in that did not work. */
const SIGN_IN_ERRORS: Record<string, string> = {
  SIGN_IN_EXPIRED: 'That sign-in took too long or was started in another browser. Try again.',
  SIGN_IN_DENIED: 'The sign-in was cancelled or refused.',
  SIGN_IN_FAILED: 'We could not confirm who you are. Try again.',
  EMAIL_NOT_ALLOWED: 'This chat only admits accounts from particular email domains.',
  SIGN_IN_UNAVAILABLE: 'Sign-in is not set up for this chat right now.',
}

/** The reason code a failed redirect sign-in left in the address bar, if any. */
function signInErrorFromUrl(): string | null {
  if (typeof window === 'undefined') return null
  const code = new URLSearchParams(window.location.search).get('signin_error')
  return code ? SIGN_IN_ERRORS[code] ?? SIGN_IN_ERRORS.SIGN_IN_FAILED : null
}

/**
 * What a visitor sees on a surface that requires sign-in, before they
 * have. Carries the tenant's name and colour so it reads as their door,
 * not ours. Email codes happen on this card; OAuth and SSO are a full-page
 * trip to the identity provider and back.
 */
function SignInScreen({
  slug,
  branding,
  available,
  style,
  onSignedIn,
}: {
  slug: string
  branding: HostedChatBranding
  available: boolean
  style: React.CSSProperties
  onSignedIn: () => void
}) {
  const sso = branding.authMode === 'sso'
  const oauth = branding.authMode === 'oauth'
  const emailCode = branding.authMode === 'email_otp'
  const [redirectError] = useState(signInErrorFromUrl)
  const redirectButton = (href: string, label: string) => (
    <a
      href={href}
      className="mt-6 inline-flex w-full items-center justify-center rounded-md px-4 py-2 text-sm font-medium"
      style={{ backgroundColor: 'var(--tenant)', color: 'var(--on-tenant)' }}
    >
      {label}
    </a>
  )
  return (
    <div style={style} className="flex min-h-screen items-center justify-center bg-background px-6 text-foreground">
      <div className="w-full max-w-sm rounded-2xl border bg-card p-8 text-center shadow-sm">
        {branding.logoUrl ? (
          <img src={branding.logoUrl} alt="" className="mx-auto mb-4 h-12 w-12 rounded-lg object-cover" />
        ) : (
          <div
            className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-lg text-lg font-semibold"
            style={{ backgroundColor: 'var(--tenant)', color: 'var(--on-tenant)' }}
          >
            {branding.appName.slice(0, 1).toUpperCase()}
          </div>
        )}
        <h1 className="font-heading text-xl font-semibold">Sign in to {branding.appName}</h1>
        {redirectError && available && (
          <p role="alert" className="mt-3 text-sm text-destructive">
            {redirectError}
          </p>
        )}
        {!available ? (
          <p className="mt-2 text-sm text-muted-foreground">
            This chat is not accepting sign-ins right now. Please contact {branding.appName}.
          </p>
        ) : sso ? (
          <>
            <p className="mt-2 text-sm text-muted-foreground">Use your organization account to continue.</p>
            {redirectButton(hostedChatApi.ssoLoginUrl(slug), 'Continue with single sign-on')}
          </>
        ) : oauth ? (
          <>
            <p className="mt-2 text-sm text-muted-foreground">
              Sign in with {branding.signInProvider ?? 'your account'} to continue.
            </p>
            {redirectButton(hostedChatApi.oauthLoginUrl(slug), `Continue with ${branding.signInProvider ?? 'your account'}`)}
          </>
        ) : emailCode ? (
          <EmailCodeSignIn slug={slug} onSignedIn={onSignedIn} />
        ) : (
          <p className="mt-2 text-sm text-muted-foreground">
            This chat is not accepting sign-ins right now. Please contact {branding.appName}.
          </p>
        )}
        {!branding.whiteLabel && (
          <p className="mt-6 text-xs text-muted-foreground">Powered by almyty</p>
        )}
      </div>
    </div>
  )
}

/**
 * Two steps on one card: the address, then the six-digit code mailed to
 * it. The code only works in this browser (it is tied to the session
 * cookie), so there is nothing to copy between devices.
 */
function EmailCodeSignIn({ slug, onSignedIn }: { slug: string; onSignedIn: () => void }) {
  const [step, setStep] = useState<'email' | 'code'>('email')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const send = async (e?: React.FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await hostedChatApi.startEmailSignIn(slug, email.trim())
      setStep('code')
      setCode('')
    } catch (err) {
      setError(getApiErrorMessage(err, 'Could not send the code. Please try again.'))
    } finally {
      setBusy(false)
    }
  }

  const verify = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await hostedChatApi.verifyEmailSignIn(slug, email.trim(), code.trim())
      onSignedIn()
    } catch (err) {
      setError(getApiErrorMessage(err, 'That code did not work. Please try again.'))
    } finally {
      setBusy(false)
    }
  }

  const buttonStyle = { backgroundColor: 'var(--tenant)', color: 'var(--on-tenant)' }

  return step === 'email' ? (
    <Form onSubmit={send} className="mt-4 space-y-3 text-left">
      <p className="text-sm text-muted-foreground">We will email you a one-time code.</p>
      <label htmlFor="hosted-chat-email" className="sr-only">
        Email address
      </label>
      <input
        id="hosted-chat-email"
        type="email"
        required
        autoComplete="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="you@example.com"
        className="w-full rounded-md border bg-field px-3 py-2 text-sm"
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy || !email.trim()}
        className="inline-flex w-full items-center justify-center rounded-md px-4 py-2 text-sm font-medium disabled:opacity-60"
        style={buttonStyle}
      >
        {busy ? 'Sending...' : 'Email me a code'}
      </button>
    </Form>
  ) : (
    <Form onSubmit={verify} className="mt-4 space-y-3 text-left">
      <p className="text-sm text-muted-foreground">
        Enter the 6-digit code we sent to <span className="font-medium text-foreground">{email.trim()}</span>.
      </p>
      <label htmlFor="hosted-chat-code" className="sr-only">
        Sign-in code
      </label>
      <input
        id="hosted-chat-code"
        inputMode="numeric"
        autoComplete="one-time-code"
        pattern="[0-9 ]{6,7}"
        maxLength={7}
        required
        value={code}
        onChange={(e) => setCode(e.target.value)}
        placeholder="123456"
        className="w-full rounded-md border bg-field px-3 py-2 text-center font-mono text-lg tracking-widest"
      />
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy || code.trim().length < 6}
        className="inline-flex w-full items-center justify-center rounded-md px-4 py-2 text-sm font-medium disabled:opacity-60"
        style={buttonStyle}
      >
        {busy ? 'Checking...' : 'Sign in'}
      </button>
      <div className="flex justify-between text-xs text-muted-foreground">
        <button type="button" className="underline" onClick={() => setStep('email')}>
          Use a different address
        </button>
        <button type="button" className="underline" disabled={busy} onClick={() => void send()}>
          Send a new code
        </button>
      </div>
    </Form>
  )
}

export function HostedChatPage({ slug }: HostedChatPageProps) {
  const [conversationId, setConversationId] = useState<string | null>(null)
  /**
   * The thread on screen right now, readable from a stream handler.
   *
   * A reply streams into the thread it was sent from, and the visitor can
   * open a different conversation while it is in flight. Without this the
   * old run's tokens appended to whatever was now displayed, and its
   * final transcript reconcile overwrote the newly opened thread
   * entirely.
   */
  const activeThreadRef = useRef<string | null>(null)
  const [messages, setMessages] = useState<PendingMessage[]>([])
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  // Opening a past conversation is a round trip; without this the page fell
  // back to the empty state and looked like the thread had no messages.
  const [loadingThread, setLoadingThread] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<'conversation' | 'visitor' | null>(null)
  const [visitorAction, setVisitorAction] = useState<VisitorAction | null>(null)
  // "How it is set up", shown inline above the conversation when the chat offers it.
  const [setupOpen, setSetupOpen] = useState(false)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  // The open reply stream, if any; closing it also stops it reconnecting.
  const streamRef = useRef<{ close: () => void } | null>(null)
  // Files the visitor attaches to the next message, uploaded as picked.
  const uploadAttachment = useCallback((file: File) => hostedChatApi.uploadAttachment(slug, file), [slug])
  const attachments = useChatAttachments(uploadAttachment)
  const clearAttachments = attachments.clear

  const {
    data: branding,
    isLoading,
    isError,
  } = useQuery({
    queryKey: ['hosted-chat-branding', slug],
    queryFn: () => hostedChatApi.branding(slug),
    retry: false,
  })

  // A surface that requires sign-in admits nobody until the backend says
  // this visitor is signed in the required way. Public surfaces skip the
  // round trip entirely.
  const requiresAuth = !!branding && branding.authMode !== 'public_link'
  const {
    data: me,
    isLoading: meLoading,
    refetch: refetchMe,
  } = useQuery({
    queryKey: ['hosted-chat-me', slug],
    queryFn: () => hostedChatApi.me(slug),
    enabled: requiresAuth,
    retry: false,
  })
  const admitted = !!branding && (!requiresAuth || me?.authenticated === true)

  const { data: conversations, refetch: refetchConversations } = useQuery({
    queryKey: ['hosted-chat-conversations', slug],
    queryFn: () => hostedChatApi.conversations(slug),
    enabled: admitted,
  })

  const accent = branding?.primaryColor ?? '#1469EC'
  const onAccent = useMemo(() => readableOn(accent), [accent])

  // The tenant picks one colour; everything else derives from it so a
  // brand colour cannot produce an unreadable page.
  const style = useMemo(
    () => ({ '--tenant': accent, '--on-tenant': onAccent }) as React.CSSProperties,
    [accent, onAccent],
  )

  useEffect(() => {
    if (branding?.appName) document.title = branding.appName
  }, [branding?.appName])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages])

  // Close any open stream when the page goes away, so a navigation does
  // not leave an EventSource retrying forever in the background.
  useEffect(() => () => streamRef.current?.close(), [])

  const startNew = useCallback(() => {
    // Closing the EventSource fires nothing -- no `done`, no `onerror` --
    // and `finish()` is the only place that clears `sending`. Without the
    // line below, starting a new chat (or deleting the open one) while a
    // reply is streaming left the composer disabled with a spinner for the
    // life of the page; the visitor had to reload to type again.
    streamRef.current?.close()
    setSending(false)
    setConversationId(null)
    setMessages([])
    // Starting fresh cancels any "opening conversation" spinner still on screen.
    setLoadingThread(false)
    setError(null)
    setSidebarOpen(false)
    // Files picked for the old thread are not sent into the new one.
    clearAttachments()
  }, [clearAttachments])

  const downloadMyData = useCallback(async () => {
    setError(null)
    setVisitorAction('export')
    try {
      const exported = await hostedChatApi.exportData(slug)
      downloadBlob(exported.blob, exported.filename)
    } catch (err: any) {
      setError(getApiErrorMessage(err, 'Your data could not be downloaded. Please try again.'))
    } finally {
      setVisitorAction(null)
    }
  }, [slug])

  const deleteVisitorData = useCallback(async () => {
    const action = confirmDelete
    if (!action || (action === 'conversation' && !conversationId)) return

    setConfirmDelete(null)
    setError(null)
    setVisitorAction(action)
    try {
      if (action === 'conversation') {
        await hostedChatApi.deleteConversation(slug, conversationId!)
        startNew()
        await refetchConversations()
      } else {
        streamRef.current?.close()
        await hostedChatApi.deleteMe(slug)
        reloadAfterVisitorDeletion()
      }
    } catch (err: any) {
      setError(getApiErrorMessage(err, 'Your data could not be deleted. Please try again.'))
    } finally {
      setVisitorAction(null)
    }
  }, [confirmDelete, conversationId, refetchConversations, slug, startNew])

  // One place keeps the ref and the state in step, so a stream handler
  // can never read a stale thread id.
  useEffect(() => {
    activeThreadRef.current = conversationId
  }, [conversationId])

  /**
   * Follow one reply as it is written, into the thread it belongs to.
   *
   * Used right after the visitor sends a message, and when the page opens a
   * conversation whose reply is still being written (after a reload, or
   * from the list): then the stream is opened with no position, so the
   * server sends the reply from its start, then live. Only the reply ever
   * comes over it, never the agent's steps.
   *
   * A connection that drops mid-answer is opened again from the last frame
   * it showed (`after`): the server sends the reply text from there on, then
   * live, so nothing is missed and nothing shows twice. A connection that
   * will not open (dropped, or refused because this visitor is reconnecting
   * too often) is tried again with backoff, a few times, and then the page
   * reads the transcript.
   */
  const followReply = useCallback(
    (runId: string, threadId: string) => {
      setSending(true)
      // The reply renders as markdown from its first word, not as raw text while the renderer loads.
      preloadMarkdown()
      // Placeholder the reply streams into, so the page shows progress
      // rather than a frozen input.
      setMessages((current) => [
        ...current.filter((m) => m.id !== `run-${runId}`),
        {
          id: `run-${runId}`,
          role: 'assistant',
          content: '',
          createdAt: new Date().toISOString(),
          streaming: true,
        },
      ])

      streamRef.current?.close()
      let lastId: string | undefined
      let failures = 0
      let stopped = false
      let source: EventSource | null = null
      let retry: ReturnType<typeof setTimeout> | null = null
      const stream = {
        close: () => {
          stopped = true
          if (retry) clearTimeout(retry)
          source?.close()
        },
      }
      streamRef.current = stream

      // Both the done event and onerror route here, and a closed
      // EventSource can still fire onerror after done; reconcile once.
      let finished = false
      const finish = async (reason?: string) => {
        if (finished) return
        finished = true
        stream.close()
        setSending(false)

        // The visitor moved to another conversation while this was in
        // flight. The stream still has to close and release the composer
        // -- closing it from openConversation would leave `sending` stuck
        // true forever, because only these handlers clear it -- but it
        // must not write the finished thread over the one now on screen.
        if (activeThreadRef.current !== threadId) {
          refetchConversations()
          return
        }

        // The stream carries progress; the transcript is the source of
        // truth, so reconcile once rather than trusting accumulated
        // chunks (a non-streaming run would otherwise leave the reply
        // empty).
        let thread: Awaited<ReturnType<typeof hostedChatApi.messages>>
        try {
          thread = await hostedChatApi.messages(slug, threadId)
        } catch {
          // Transcript fetch failed too: keep the visitor's turn, drop the
          // empty placeholder, and say so rather than hanging silently.
          setMessages((current) => current.filter((m) => !m.streaming))
          setError("The assistant couldn't reply just now. Please try again in a moment.")
          return
        }
        setMessages(thread.messages)
        refetchConversations()
        // A run that failed (provider outage, quota, tool error) leaves the
        // transcript ending on the visitor's turn. Without saying so the
        // page just goes quiet, which reads as "ignored".
        const last = thread.messages[thread.messages.length - 1]
        const unanswered = !last || last.role === 'user'
        if (reason === 'approval.rejected') {
          setError(APPROVAL_REJECTED)
        } else if (reason === 'approval.expired') {
          setError(APPROVAL_EXPIRED)
        } else if (reason === 'run.cancelled') {
          setError('That reply was cancelled. Please try again.')
        } else if (reason === 'run.failed' || unanswered) {
          setError("The assistant couldn't reply just now. Please try again in a moment.")
        }
      }

      const open = () => {
        if (stopped) return
        const es = new EventSource(hostedChatApi.streamUrl(slug, runId, lastId), {
          withCredentials: true,
        })
        source = es
        // Where the visitor is in the reply: the id of the last frame shown.
        const seen = (event: Event) => {
          const id = (event as MessageEvent).lastEventId
          if (id) lastId = id
          failures = 0
        }
        es.addEventListener('open', () => {
          failures = 0
        })

        es.addEventListener('token', (event) => {
          seen(event)
          // Only if the visitor is still looking at the thread this run
          // belongs to. Switching conversations mid-stream used to append
          // the old reply's tokens into whatever was now on screen.
          if (activeThreadRef.current !== threadId) return
          const payload = JSON.parse((event as MessageEvent).data || '{}')
          const chunk = payload.token ?? payload.text ?? payload.content ?? ''
          if (!chunk) return
          setMessages((current) =>
            current.map((m) => (m.id === `run-${runId}` ? { ...m, content: m.content + chunk, waiting: undefined } : m)),
          )
        })

        // The server took back what it streamed for this reply: the step
        // it came from turned out not to be the answer. Clear it so none of
        // it stays on screen; the answer, if there is one, streams in after.
        es.addEventListener('reset', (event) => {
          seen(event)
          if (activeThreadRef.current !== threadId) return
          setMessages((current) =>
            current.map((m) => (m.id === `run-${runId}` ? { ...m, content: '' } : m)),
          )
        })

        // The run stopped for a person on the team to approve a step, which
        // can take hours; `resumed` says it is working on the reply again.
        // A token means the same. Neither carries reply text, so no `seen`.
        const waitingFor = (waiting: PendingMessage['waiting']) => {
          if (activeThreadRef.current !== threadId) return
          setMessages((current) => current.map((m) => (m.id === `run-${runId}` ? { ...m, waiting } : m)))
        }
        es.addEventListener('waiting', () => waitingFor('approval'))
        es.addEventListener('resumed', () => waitingFor(undefined))

        es.addEventListener('done', (event) => {
          let reason: string | undefined
          try {
            reason = JSON.parse((event as MessageEvent).data || '{}').reason
          } catch {
            /* malformed payload: fall through to the transcript check */
          }
          void finish(reason)
        })

        // The server asks the page to wait: this visitor has been opening
        // the stream too often. An EventSource cannot read a 429 or its
        // Retry-After, so the wait comes as a frame; the page waits exactly
        // that long, and it is not counted as a failed attempt.
        let held = false
        es.addEventListener('retry', (event) => {
          let wait = 5_000
          try {
            wait = Number(JSON.parse((event as MessageEvent).data || '{}').retryAfterMs) || wait
          } catch {
            /* malformed payload: the default wait */
          }
          held = true
          es.close()
          if (finished || stopped) return
          retry = setTimeout(open, wait)
        })

        // The connection dropped, the server ended it at its time limit, or
        // it could not be opened: open it again from the last frame shown.
        es.onerror = () => {
          if (finished || stopped || held || source !== es) return
          es.close()
          if (failures >= STREAM_RECONNECT_DELAYS_MS.length) {
            void finish()
            return
          }
          retry = setTimeout(open, STREAM_RECONNECT_DELAYS_MS[failures++])
        }
      }
      open()
    },
    [refetchConversations, slug],
  )

  // `override`: a message the page sends for the visitor ("Check this flight
  // again with my rule"), instead of what is in the composer.
  const send = useCallback(async (override?: string) => {
    const text = (override ?? draft).trim()
    // A message can be files alone; it waits for an upload still running.
    const attachmentIds = attachments.readyIds
    if ((!text && !attachmentIds.length) || sending || attachments.uploading) return

    setError(null)
    if (override === undefined) setDraft('')
    setSending(true)
    setMessages((current) => [
      ...current,
      {
        id: `local-${current.length}`,
        role: 'user',
        // The files as the transcript names them once the message is stored.
        content: [text, ...attachments.readyNames.map((name) => `[Attachment: ${name}]`)].filter(Boolean).join('\n\n'),
        createdAt: new Date().toISOString(),
      },
    ])

    try {
      const { runId, conversationId: threadId } = await hostedChatApi.send(
        slug,
        text,
        conversationId ?? undefined,
        attachmentIds,
      )
      // Sent: the files belong to the message now.
      attachments.clear()
      setConversationId(threadId)
      // Synchronously too: the effect that mirrors state into this ref
      // runs after render, and the stream handlers below are registered
      // in this same tick. Without this a brand-new conversation would
      // compare against the previous (or null) thread and drop its own
      // tokens.
      activeThreadRef.current = threadId
      followReply(runId, threadId)
    } catch (err: any) {
      setSending(false)
      const status = err?.response?.status
      // Signed out (or never signed in) on a surface that requires it:
      // re-ask the backend and the page flips to the sign-in screen.
      if (status === 401) void refetchMe()
      const code = err?.response?.data?.error?.code
      const said = err?.response?.data?.error?.message
      setError(
        status === 429 && code === 'VISITOR_RATE_LIMITED'
          ? said || "You've sent a lot of messages in a short time. Please wait a moment."
          : status === 429 && code === 'CHANNEL_SPEND_CAP_REACHED'
            ? // The app has spent its allowance for the day (or month): the
              // server's own plain sentence, never "busy", which would send
              // the visitor to retry something that cannot succeed today.
              said || 'This chat has reached its limit for today.'
            : status === 429
              ? 'This assistant is busy right now. Please try again in a moment.'
              : getApiErrorMessage(err, 'Something went wrong. Please try again.'),
      )
      // Drop the optimistic user turn: leaving it implies it was sent.
      setMessages((current) => current.filter((m) => !m.id.startsWith('local-')))
    }
  }, [attachments, conversationId, draft, followReply, sending, slug])

  /**
   * Open one of the visitor's conversations. When its reply is still being
   * written (`openRunId`), the page follows it live from its start, the
   * same way it does right after a message, instead of showing the
   * visitor's turn unanswered. `quiet` is the page coming back to the
   * conversation it had open before a reload: if that one is gone, the
   * page simply starts fresh.
   */
  const openConversation = useCallback(
    async (id: string, opts: { quiet?: boolean } = {}) => {
      setSidebarOpen(false)
      setConversationId(id)
      // Synchronously, as in send(): the reply followed below checks it.
      activeThreadRef.current = id
      setError(null)
      // Clear the old thread and flag the fetch: without a pending flag the
      // visitor stared at the greeting for the whole round trip, as if the
      // conversation they clicked were empty.
      setMessages([])
      setLoadingThread(true)
      try {
        const thread = await hostedChatApi.messages(slug, id)
        // The visitor opened something else meanwhile.
        if (activeThreadRef.current !== id) return
        setMessages(thread.messages)
        if (thread.openRunId) followReply(thread.openRunId, id)
      } catch (err: any) {
        // Previously uncaught: the rejection went unhandled, setMessages never
        // ran, and the next message the visitor sent was posted into a thread
        // whose history was invisible to them. Drop back to a new conversation
        // and say what happened instead.
        if (activeThreadRef.current !== id) return
        setConversationId(null)
        activeThreadRef.current = null
        if (!opts.quiet) setError(getApiErrorMessage(err, 'That conversation could not be opened. Please try again.'))
      } finally {
        setLoadingThread(false)
      }
    },
    [followReply, slug],
  )

  // The conversation this tab has open, kept for the tab only, so a reload
  // comes back to it (and to its reply, if that is still being written)
  // rather than to an empty page. Nothing else is kept: the conversation
  // id is not a credential, the cookie is.
  const openKey = `almyty-chat-open-${slug}`
  const restored = useRef(false)
  useEffect(() => {
    if (!admitted || restored.current) return
    restored.current = true
    let saved: string | null = null
    try {
      saved = window.sessionStorage.getItem(openKey)
    } catch {
      /* storage unavailable: nothing to come back to */
    }
    if (saved && !activeThreadRef.current) void openConversation(saved, { quiet: true })
  }, [admitted, openConversation, openKey])
  useEffect(() => {
    if (!restored.current) return
    try {
      if (conversationId) window.sessionStorage.setItem(openKey, conversationId)
      else window.sessionStorage.removeItem(openKey)
    } catch {
      /* storage unavailable: a reload starts fresh */
    }
  }, [conversationId, openKey])

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <LoadingSpinner />
      </div>
    )
  }

  if (isError || !branding) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-6">
        <div className="text-center">
          <h1 className="font-heading text-2xl font-semibold">This chat is not available</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            The link may be wrong, or the assistant may have been turned off.
          </p>
        </div>
      </div>
    )
  }

  if (requiresAuth && !admitted) {
    if (meLoading) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-background">
          <LoadingSpinner />
        </div>
      )
    }
    return (
      <SignInScreen
        slug={slug}
        branding={branding}
        available={me?.available !== false}
        style={style}
        onSignedIn={() => {
          void refetchMe()
        }}
      />
    )
  }

  const disclosure = disclosureLine(branding)
  const showEmpty = messages.length === 0 && !loadingThread
  const hasHistory = (conversations?.length ?? 0) > 0

  return (
    <div style={style} className="flex min-h-screen bg-background text-foreground">
      {/* A first-time visitor has no history, so a permanent rail would
          be 300px of empty white next to the thing they came for. It
          appears once there is something in it. */}
      {hasHistory && (
        <Sidebar
          open={sidebarOpen}
          branding={branding}
          conversations={conversations ?? []}
          activeId={conversationId}
          onOpen={openConversation}
          onNew={startNew}
          onClose={() => setSidebarOpen(false)}
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between gap-3 border-b px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            {hasHistory && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="md:hidden"
                aria-label="Conversations"
                onClick={() => setSidebarOpen(true)}
              >
                <Menu className="h-5 w-5" />
              </Button>
            )}
            <BrandMark branding={branding} />
          </div>
          <div className="flex items-center gap-1">
            {branding.showSetup && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={setupOpen}
                onClick={() => setSetupOpen((v) => !v)}
              >
                How it is set up
              </Button>
            )}
            {(branding.visitorCanDelete || branding.visitorCanExport) && (
              <VisitorMenu
                canDelete={branding.visitorCanDelete}
                canExport={branding.visitorCanExport}
                hasConversation={conversationId !== null}
                busy={visitorAction !== null}
                onDeleteConversation={() => setConfirmDelete('conversation')}
                onDownload={() => void downloadMyData()}
                onDeleteVisitor={() => setConfirmDelete('visitor')}
              />
            )}
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-3xl flex-1 flex-col px-4">
          {setupOpen && <AgentSetupPanel slug={slug} onClose={() => setSetupOpen(false)} />}
          {loadingThread ? (
            /* Fetching a past thread used to render the greeting/empty state
               for the whole round trip, so clicking a conversation looked
               like it had opened an empty one. Show that we are loading it. */
            <div
              role="status"
              aria-label="Loading conversation"
              className="flex flex-1 items-center justify-center py-10"
            >
              <LoadingSpinner />
            </div>
          ) : showEmpty ? (
            <EmptyState
              slug={slug}
              branding={branding}
              onPick={(prompt) => {
                setDraft(prompt)
              }}
              onSend={(text) => void send(text)}
            />
          ) : (
            <div className="flex-1 space-y-6 py-6">
              {/* Before and after: the recorded answer above the same question asked again. */}
              {branding.hasRecordedRun && (
                <RecordedRunBefore slug={slug} firstMessage={messages.find((m) => m.role === 'user')?.content} />
              )}
              {messages.map((message) => (
                <MessageBubble key={message.id} message={message} />
              ))}
              {/* Once the visitor has had an answer: their own copy, and the owner's next step. */}
              {!sending && messages.some((m) => m.role === 'assistant' && m.content) && (
                <div className="space-y-3">
                  {branding.hasVisitorSettings && <TemplateStartLink slug={slug} label={TEMPLATE_START_LABEL} />}
                  {branding.nextStep && (
                    <a
                      href={branding.nextStep.url}
                      className="block rounded-xl border border-dashed px-4 py-3 text-sm font-medium hover:border-[var(--tenant)]"
                    >
                      {branding.nextStep.text} →
                    </a>
                  )}
                </div>
              )}
              <div ref={bottomRef} />
            </div>
          )}

          {error && (
            <p role="alert" className="mb-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </p>
          )}

          <div className="sticky bottom-0 bg-background pb-4 pt-2">
            {/* Under a conversation the visitor's settings stay one click away. */}
            {branding.hasVisitorSettings && !showEmpty && (
              <div className="mb-2">
                <VisitorSettingsPanel slug={slug} compact />
              </div>
            )}
            <div className="rounded-2xl border bg-card p-2 shadow-sm focus-within:ring-2 focus-within:ring-[var(--tenant)]">
              <AttachmentChips items={attachments.items} onRemove={attachments.remove} />
              <div className="flex items-end gap-2">
                <AttachButton onFiles={attachments.add} disabled={sending || attachments.full} />
                <Textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void send()
                    }
                  }}
                  rows={1}
                  aria-label="Message"
                  placeholder={`Message ${branding.appName}`}
                  className="max-h-40 min-h-[2.5rem] resize-none border-0 bg-transparent shadow-none focus-visible:ring-0"
                />
                <Button
                  type="button"
                  size="icon"
                  aria-label="Send"
                  disabled={(!draft.trim() && !attachments.readyIds.length) || sending || attachments.uploading}
                  onClick={() => void send()}
                  className="h-9 w-9 shrink-0 rounded-xl"
                  style={{ background: 'var(--tenant)', color: 'var(--on-tenant)' }}
                >
                  {sending ? <LoadingSpinner className="h-4 w-4" /> : <ArrowUp className="h-4 w-4" />}
                </Button>
              </div>
            </div>

            {/* EU AI Act Art. 50: present unless the tenant holds the
                white-label entitlement and cleared it. */}
            {disclosure && (
              <p className="mt-2 text-center text-xs text-muted-foreground">{disclosure}</p>
            )}
            {!branding.whiteLabel && (
              <p className="mt-1 text-center text-[11px] text-muted-foreground/70">
                Powered by{' '}
                <a href="https://almyty.com" className="underline underline-offset-2">
                  almyty
                </a>
              </p>
            )}
          </div>
        </main>
      </div>

      <AlertDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => !open && setConfirmDelete(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmDelete === 'conversation'
                ? 'Delete this conversation?'
                : 'Delete everything about you?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmDelete === 'conversation'
                ? 'This permanently removes this conversation and its messages.'
                : 'This permanently removes all of your conversations, messages, runs, and visitor record. The page will reload with a new private visitor identity.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={visitorAction !== null}
              onClick={() => void deleteVisitorData()}
            >
              {confirmDelete === 'conversation' ? 'Delete conversation' : 'Delete my data'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function VisitorMenu({
  canDelete,
  canExport,
  hasConversation,
  busy,
  onDeleteConversation,
  onDownload,
  onDeleteVisitor,
}: {
  canDelete: boolean
  canExport: boolean
  hasConversation: boolean
  busy: boolean
  onDeleteConversation: () => void
  onDownload: () => void
  onDeleteVisitor: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Privacy and visitor data"
          disabled={busy}
        >
          <MoreHorizontal className="h-5 w-5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {canExport && (
          <DropdownMenuItem onClick={onDownload}>
            <Download className="mr-2 h-4 w-4" />
            Download my data
          </DropdownMenuItem>
        )}
        {canDelete && hasConversation && (
          <DropdownMenuItem onClick={onDeleteConversation}>
            <Trash2 className="mr-2 h-4 w-4" />
            Delete this conversation
          </DropdownMenuItem>
        )}
        {canDelete && (canExport || hasConversation) && <DropdownMenuSeparator />}
        {canDelete && (
          <DropdownMenuItem className="text-destructive" onClick={onDeleteVisitor}>
            <Trash2 className="mr-2 h-4 w-4" />
            Delete everything about me
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function BrandMark({ branding }: { branding: HostedChatBranding }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {branding.logoUrl ? (
        <img src={branding.logoUrl} alt="" className="h-7 w-7 rounded-md object-contain" />
      ) : (
        <span
          aria-hidden
          className="flex h-7 w-7 items-center justify-center rounded-md text-sm font-semibold"
          style={{ background: 'var(--tenant)', color: 'var(--on-tenant)' }}
        >
          {(branding.appName || '?').charAt(0).toUpperCase()}
        </span>
      )}
      <span className="truncate font-heading text-sm font-semibold">
        {branding.appName || 'Assistant'}
      </span>
    </div>
  )
}

function EmptyState({
  slug,
  branding,
  onPick,
  onSend,
}: {
  slug: string
  branding: HostedChatBranding
  onPick: (prompt: string) => void
  /** Send a message for the visitor: the recorded question again, under their rule. */
  onSend: (text: string) => void
}) {
  // The question first (the greeting is the hook), then the recorded answer,
  // then the rule the visitor can change and send the same question again.
  const extras = !!branding.hasRecordedRun || !!branding.hasVisitorSettings
  const { data: recorded } = useQuery({
    queryKey: ['hosted-chat-recorded-run', slug],
    queryFn: () => hostedChatApi.recordedRun(slug),
    enabled: !!branding.hasRecordedRun,
    retry: false,
  })
  return (
    <div className={cn('flex flex-1 flex-col items-center pb-8 text-center', extras ? 'justify-start gap-4 pt-6' : 'justify-end')}>
      <h1 className={cn('font-heading font-semibold tracking-tight', extras ? 'text-2xl sm:text-3xl' : 'text-3xl')}>
        {branding.greeting || `How can I help?`}
      </h1>
      {branding.hasRecordedRun && <RecordedRunCard slug={slug} />}
      {branding.hasVisitorSettings && (
        <VisitorSettingsPanel
          slug={slug}
          onRetry={recorded?.input ? () => onSend(recorded.input) : undefined}
        />
      )}
      {branding.suggestedPrompts.length > 0 && (
        // auto-fit rather than a fixed column count: three prompts
        // centre as a row instead of wrapping to 2 + an orphan.
        <div className="mt-8 grid w-full max-w-2xl justify-center gap-2 [grid-template-columns:repeat(auto-fit,minmax(180px,1fr))]">
          {branding.suggestedPrompts.map((prompt) => (
            <button
              key={prompt}
              type="button"
              onClick={() => onPick(prompt)}
              className="rounded-xl border bg-card px-4 py-3 text-left text-sm transition-colors hover:border-[var(--tenant)] hover:bg-[color-mix(in_srgb,var(--tenant)_6%,transparent)]"
            >
              {prompt}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function MessageBubble({ message }: { message: PendingMessage }) {
  const isUser = message.role === 'user'
  return (
    <div className={cn('flex', isUser ? 'justify-end' : 'justify-start')}>
      <div
        className={cn(
          'max-w-[85%] break-words rounded-2xl px-4 py-2.5 text-sm leading-relaxed',
          isUser ? 'whitespace-pre-wrap' : 'bg-muted',
        )}
        style={isUser ? { background: 'var(--tenant)', color: 'var(--on-tenant)' } : undefined}
      >
        {message.content ? (
          isUser ? (
            message.content
          ) : (
            <AssistantMarkdown streaming={!!message.streaming}>{message.content}</AssistantMarkdown>
          )
        ) : message.streaming && !message.waiting ? (
          <StreamingDots />
        ) : null}
        {message.streaming && message.waiting === 'approval' && (
          // A step needs a person on the team, which can take hours: say
          // so, rather than leave the visitor watching dots.
          <p role="status" className={cn('text-muted-foreground', message.content && 'mt-2')}>
            {WAITING_FOR_APPROVAL}
          </p>
        )}
      </div>
    </div>
  )
}


function StreamingDots() {
  return (
    <span className="inline-flex gap-1 py-1" aria-label="Thinking">
      {[0, 150, 300].map((delay) => (
        <span
          key={delay}
          className="h-1.5 w-1.5 animate-bounce rounded-full bg-current opacity-60"
          style={{ animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  )
}

function Sidebar({
  open,
  branding,
  conversations,
  activeId,
  onOpen,
  onNew,
  onClose,
}: {
  open: boolean
  branding: HostedChatBranding
  conversations: Array<{ id: string; title: string }>
  activeId: string | null
  onOpen: (id: string) => void
  onNew: () => void
  onClose: () => void
}) {
  return (
    <aside
      className={cn(
        'fixed inset-y-0 left-0 z-40 w-72 border-r bg-card p-3 transition-transform md:static md:translate-x-0',
        open ? 'translate-x-0' : '-translate-x-full',
      )}
    >
      <div className="flex items-center justify-between md:hidden">
        <BrandMark branding={branding} />
        <Button type="button" variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
          <X className="h-5 w-5" />
        </Button>
      </div>

      <Button
        type="button"
        variant="outline"
        className="mt-3 w-full justify-start gap-2 md:mt-0"
        onClick={onNew}
      >
        <MessageSquarePlus className="h-4 w-4" />
        New chat
      </Button>

      <nav className="mt-4 space-y-1 overflow-y-auto" aria-label="Conversations">
        {conversations.map((conversation) => (
          <button
            key={conversation.id}
            type="button"
            onClick={() => onOpen(conversation.id)}
            aria-current={conversation.id === activeId ? 'true' : undefined}
            className={cn(
              'w-full truncate rounded-lg px-3 py-2 text-left text-sm transition-colors',
              conversation.id === activeId ? 'bg-muted font-medium' : 'hover:bg-muted/60',
            )}
          >
            {conversation.title}
          </button>
        ))}
      </nav>
    </aside>
  )
}
