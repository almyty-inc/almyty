/**
 * What one step of a run did, in plain words. The run view printed each
 * step's input and output as one line of raw JSON ("Out: {"found":2,
 * "memories":[...", "Out: {"saved":0}"), which read as developer output.
 * Each step type now says what happened in a sentence, lists what matters
 * (the memories read, the facts saved, the model's reply, a tool's inputs
 * and answer), and keeps the raw data one click away, closed by default.
 */
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { cn, pluralized } from '@/lib/utils'
import type { AgentRunStep } from '@/types'
import { RecalledMemories } from './recalled-memories'
import { ShellOutput, StepMachineLine, shellResultOf } from './runner-step'
import { ToolResultView, hasToolResultView } from './tool-result-view'
import { AssistantMarkdown } from '@/components/hosted-chat/assistant-markdown'

type Step = Pick<AgentRunStep, 'type' | 'input' | 'output'> & Partial<Pick<AgentRunStep, 'machine'>>

function obj(v: unknown): Record<string, any> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : {}
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** Whose memory a step read or wrote, from the scope it records. */
export function memoryOwner(scope: unknown): string | null {
  switch (scope) {
    case 'agent':
      return "this agent's own"
    case 'user':
      return "this person's"
    case 'workspace':
      return 'shared across the workspace'
    default:
      return null
  }
}

/** "Found 2 memories (this agent's own)". */
export function memoryRecallSummary(step: Step): string {
  const out = obj(step.output)
  const found = count(out.found) || (Array.isArray(out.memories) ? out.memories.length : 0)
  if (!found && typeof out.skipped === 'string') return 'Nothing to look up in memory'
  const head = found > 0 ? `Found ${pluralized(found, 'memory', 'memories')}` : 'No memories found'
  const owner = memoryOwner(obj(step.input).scope)
  return owner ? `${head} (${owner})` : head
}

/** "Saved 2 new facts", "Nothing new to save (2 already known)". */
export function memorySaveSummary(step: Step): string {
  const out = obj(step.output)
  const saved = count(out.saved)
  const known = count(out.duplicates)
  const alsoKnown = known ? ` (${known} already known)` : ''
  if (saved > 0) {
    const mode = obj(step.input).save
    if (mode === 'conversation') return `Saved the conversation${alsoKnown}`
    const noun = mode === 'facts' ? ['new fact', 'new facts'] : ['new memory', 'new memories']
    return `Saved ${pluralized(saved, noun[0], noun[1])}${alsoKnown}`
  }
  if (typeof out.skipped === 'string' && out.skipped) return `Nothing saved: ${out.skipped}`
  return `Nothing new to save${alsoKnown}`
}

/** What a save left out on purpose, as a sentence, or null. */
export function memorySaveLeftOut(step: Step): string | null {
  const dropped = obj(step.output).dropped
  if (typeof dropped !== 'string' || !dropped) return null
  if (dropped === 'never-save rules') return 'Some of it was left out by the never-save rules'
  return `Left out ${dropped}`
}

/** "2 messages · 5 tools available": what a model call was given. */
export function modelCallContext(step: Step): string | null {
  const input = obj(step.input)
  const parts: string[] = []
  if (typeof input.messageCount === 'number') parts.push(pluralized(input.messageCount, 'message'))
  if (typeof input.toolCount === 'number' && input.toolCount > 0) parts.push(`${pluralized(input.toolCount, 'tool')} available`)
  return parts.length ? parts.join(' · ') : null
}

/** The step records the reply's first 200 characters: a cut one says so. */
const REPLY_RECORDED_CHARS = 200

/** Markdown marks taken out, so a reply reads as prose in one block. */
export function plainText(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .trim()
}

/** What the model answered on a step, in words: its reply, the tools it called, or what it is waiting for. */
export function modelCallReply(step: Step, toolLabels: Record<string, string> = {}): string | null {
  if (typeof step.output === 'string') return step.output.trim() ? plainText(step.output) : null
  const out = obj(step.output)
  if (typeof out.content === 'string' && out.content.trim()) {
    const text = plainText(out.content)
    return out.content.length >= REPLY_RECORDED_CHARS ? `${text}…` : text
  }
  if (Array.isArray(out.toolCalls) && out.toolCalls.length) {
    // A teammate by the name set on the page, not its tool id.
    const names = out.toolCalls
      .map((t: any) => (typeof t?.label === 'string' && t.label ? t.label : typeof t?.name === 'string' ? toolLabels[t.name] ?? t.name : null))
      .filter((n: unknown) => typeof n === 'string' && n)
    return names.length ? `Called ${names.join(', ')}` : `Called ${pluralized(out.toolCalls.length, 'tool')}`
  }
  switch (out.status) {
    case 'waiting_input':
      return typeof out.question === 'string' && out.question ? `Asked: ${out.question}` : 'Waiting for an answer'
    case 'sleeping':
      // Another run has the hosted workspace: the reason is the whole sentence.
      if (out.waitingFor === 'workspace' && typeof out.reason === 'string' && out.reason) return out.reason
      return typeof out.reason === 'string' && out.reason ? `Waiting: ${out.reason}` : 'Waiting'
    case 'waiting_approval': {
      const held = Array.isArray(out.heldToolCalls) ? out.heldToolCalls.map((h: any) => h?.tool).filter(Boolean) : []
      return held.length ? `Waiting for approval of ${held.join(', ')}` : 'Waiting for approval'
    }
    case 'waiting_for_machine':
      return 'Waiting for the machine to start'
    case 'waiting_for_workspace':
      return 'Waiting for the workspace (another run is using it)'
    case 'waiting_client_tool': {
      const calls = Array.isArray(out.clientToolCalls) ? out.clientToolCalls.map((c: any) => c?.tool).filter(Boolean) : []
      return calls.length ? `Waiting for your editor to run ${calls.join(', ')}` : 'Waiting for your editor'
    }
    default:
      return null
  }
}

/** "start_date" and "startDate" read "start date". */
function labelOf(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
}

function valueText(v: unknown, max = 160): string {
  // A list of words (a memory's tags) reads as words, not a JSON array.
  const words = Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number') ? v.join(', ') : null
  const s = words !== null ? words : typeof v === 'string' ? v : v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
  const line = s.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * The memories a recall_memory call handed back, as plain text. Its answer
 * is a numbered or dashed list, and older runs prefixed each line with the
 * memory's tier and score ("1. [long] (score: 0.38) ..."): those are left
 * out, so the step reads like the run's own "Recalled from memory" step.
 * Null when the call is not recall_memory or its answer is not a list.
 */
export function recalledByTool(step: Step): string[] | null {
  if (obj(step.input).tool !== 'recall_memory' || typeof step.output !== 'string') return null
  const items: string[] = []
  for (const raw of step.output.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    const item = /^(?:\d+\.|-)\s+(.*)$/.exec(line)
    if (item) {
      items.push(item[1].replace(/^\[[^\]]*\]\s*/, '').replace(/^\(score:\s*[-\d.]+\)\s*/i, '').trim())
    } else if (items.length) {
      // A memory that runs over more than one line.
      items[items.length - 1] = `${items[items.length - 1]} ${line}`
    } else {
      return null
    }
  }
  const texts = items.filter(Boolean)
  return texts.length ? texts : null
}

/** "Looked up in memory: pottery shop next step". */
export function memoryLookupSummary(step: Step): string {
  const params = obj(obj(step.input).parameters ?? obj(step.input).arguments)
  const query = typeof params.query === 'string' ? params.query.replace(/\s+/g, ' ').trim() : ''
  return query ? `Looked up in memory: ${query}` : 'Looked up in memory'
}

/**
 * What a recall_memory call found, for a person. When everything it found
 * was given to the run already, the tool answers
 * `{ memories: [], alreadyInContext: 4, note }`, the note written for the
 * model ("No other memories: the relevant ones are already in your
 * context..."): the step says "No new memories found (4 already in
 * context)" and keeps the note under "Raw data". Earlier runs answered with
 * that sentence alone, which is read the same way. Null for an answer it
 * does not know, which is shown as it is.
 */
export function memoryLookupResult(step: Step): string | null {
  const texts = recalledByTool(step)
  if (texts) return `Found ${pluralized(texts.length, 'memory', 'memories')}`
  const already = obj(step.output).alreadyInContext
  if (typeof already === 'number') return already > 0 ? `No new memories found (${already} already in context)` : 'No memories found'
  const answer = outputText(step.output)
  if (!answer) return null
  if (/already in your context/i.test(answer)) return 'No new memories found (already in context)'
  if (/^no relevant memories found/i.test(answer.trim())) return 'No memories found'
  return null
}

/**
 * What a store_memory call did, for a person, from the tool's answer to the
 * model ("Saved. It is kept once this run finishes with its answer; there is
 * no need to save it again."). Null for an answer it does not know.
 */
export function memoryStoreSummary(step: Step): string | null {
  const answer = outputText(step.output)?.trim()
  if (!answer) return null
  if (/^saved\b/i.test(answer)) return 'Saved 1 new memory, kept when the run finishes'
  if (/^already in memory/i.test(answer)) return 'Already in memory: not saved again'
  if (/^not saved\b/i.test(answer)) return /never to save/i.test(answer) ? 'Not saved: the never-save rules cover it' : 'Not saved'
  return null
}

/** A tool step's tool and its inputs as label and value, ids left out. */
export function toolCallOf(step: Step): { tool: string; params: Array<[label: string, value: string]> } | null {
  const input = obj(step.input)
  if (typeof input.tool !== 'string' || !input.tool) return null
  const raw = input.parameters ?? input.arguments ?? input.args
  const params = Object.entries(obj(raw))
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => [labelOf(k), valueText(v)] as [string, string])
  return { tool: input.tool, params }
}

/** The text an output says, when it is text or carries one; null for data. */
export function outputText(output: unknown): string | null {
  if (typeof output === 'string') return output.trim() ? output : null
  if (typeof output === 'number' || typeof output === 'boolean') return String(output)
  const o = obj(output)
  for (const key of ['content', 'text', 'message', 'result', 'answer', 'summary']) {
    if (typeof o[key] === 'string' && o[key].trim()) return o[key]
  }
  return null
}

const LONG_CHARS = 280
const LONG_LINES = 3

/**
 * Text folded to its first lines until "Show all"; `code` shows it as data,
 * `markdown` renders what a model wrote (a teammate's "## Findings") the way
 * the run's answer is rendered.
 */
export function ExpandableText({ text, code = false, markdown = false, testId }: { text: string; code?: boolean; markdown?: boolean; testId?: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > LONG_CHARS || text.split('\n').length > LONG_LINES
  return (
    <div data-testid={testId}>
      <div
        className={cn(
          markdown ? 'break-words text-sm [overflow-wrap:anywhere]' : 'whitespace-pre-wrap [overflow-wrap:anywhere]',
          !markdown && (code
            ? 'rounded border bg-code p-2 font-mono text-[0.75rem] leading-5 text-code-foreground'
            : 'text-sm'),
          long && !open
            ? markdown ? 'max-h-[4.5rem] overflow-hidden' : code ? 'max-h-[3.75rem] overflow-hidden' : 'line-clamp-3'
            : code ? 'max-h-[400px] overflow-auto' : '',
        )}
      >
        {markdown ? <AssistantMarkdown>{text}</AssistantMarkdown> : text}
      </div>
      {long && (
        <Button variant="link" size="sm" className="h-auto px-0 pt-0.5 text-xs" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show all'}
        </Button>
      )}
    </div>
  )
}

/** An output as prose when it says something, else its data pretty-printed and folded. */
export function StepOutputValue({ output, testId }: { output: unknown; testId?: string }) {
  if (output === undefined || output === null) return null
  const text = outputText(output)
  if (text !== null) return <ExpandableText text={text} testId={testId} />
  if (typeof output === 'object' && Object.keys(output as object).length === 0) return null
  return <ExpandableText text={JSON.stringify(output, null, 2)} code testId={testId} />
}

/** The step's input and output as recorded, behind a small toggle, closed by default. */
export function RawStepData({ input, output, testId }: { input?: unknown; output?: unknown; testId?: string }) {
  const [open, setOpen] = useState(false)
  const raw = {
    ...(input !== undefined && input !== null ? { input } : {}),
    ...(output !== undefined && output !== null ? { output } : {}),
  }
  if (Object.keys(raw).length === 0) return null
  return (
    <div>
      <Button
        variant="link"
        size="sm"
        className="h-auto px-0 text-xs text-muted-foreground"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        data-testid={testId ? `${testId}-toggle` : undefined}
      >
        {open ? 'Hide raw data' : 'Raw data'}
      </Button>
      {open && (
        <pre
          className="mt-1 max-h-[240px] overflow-auto rounded border bg-code p-2 font-mono text-[0.75rem] leading-5 text-code-foreground whitespace-pre-wrap [overflow-wrap:anywhere]"
          data-testid={testId}
        >
          {JSON.stringify(raw, null, 2)}
        </pre>
      )}
    </div>
  )
}

/**
 * What the lead sent a teammate and what came back, each folded to its
 * first lines until "Show all". Steps recorded before the whole texts were
 * kept carry only the answer's first 200 characters, shown as they are.
 */
export function TeammateExchange({ step, index }: { step: Step; index: number }) {
  if (step.type !== 'teammate_call') return null
  const input = obj(step.input)
  const out = obj(step.output)
  const request = typeof input.request === 'string' && input.request.trim() ? input.request : null
  const answer = typeof out.answer === 'string' && out.answer.trim() ? out.answer : null
  if (!request && !answer) return null
  return (
    <div className="space-y-1.5 pt-0.5" data-testid={`run-step-${index}-teammate`}>
      {request && (
        <div>
          <div className="text-xs font-medium text-muted-foreground">Asked</div>
          <ExpandableText text={request} markdown testId={`run-step-${index}-teammate-request`} />
        </div>
      )}
      {answer && (
        <div>
          <div className="text-xs font-medium text-muted-foreground">Answered</div>
          <ExpandableText text={answer} markdown testId={`run-step-${index}-teammate-answer`} />
        </div>
      )}
    </div>
  )
}

/**
 * Model answers kept whole on the step: the ones a strategy collects (a
 * panel's, a best-of-N candidate, a cascade draft) and the run's final
 * answer (`completed`). The final step showed a 200-character preview while
 * the Output under it had the whole memo; it now folds the same text.
 */
const STRATEGY_ANSWER_STATUSES = new Set(['panel_answer', 'candidate', 'drafted', 'completed'])

/**
 * A strategy answer on an llm_call step, whole, as the model wrote it, or
 * null for any other step. Steps recorded before answers were kept whole
 * carry only their first 200 characters, and say so with "…".
 */
export function strategyAnswerText(step: Step): string | null {
  const out = obj(step.output)
  if (!STRATEGY_ANSWER_STATUSES.has(out.status)) return null
  if (typeof out.content !== 'string' || !out.content.trim()) return null
  return out.content.length === REPLY_RECORDED_CHARS ? `${out.content}…` : out.content
}

/** The answer a panel's judge wrote from the panelists' answers, folded until "Show all". */
export function JudgedAnswer({ step, index }: { step: Step; index: number }) {
  if (step.type !== 'judge') return null
  const answer = obj(step.output).answer
  if (typeof answer !== 'string' || !answer.trim()) return null
  return (
    <div className="pt-0.5" data-testid={`run-step-${index}-judged`}>
      <div className="text-xs font-medium text-muted-foreground">Combined answer</div>
      <ExpandableText text={answer} markdown testId={`run-step-${index}-judged-answer`} />
    </div>
  )
}

/**
 * The body of an autonomous run's step, by type: memory lookups and saves,
 * model calls and tool calls each in their own words; any other step its
 * input as label and value and its output as text.
 */
export function StepBody({
  step,
  index,
  agentId,
  hideOutput = false,
  toolLabels,
}: {
  step: Step
  index: number
  agentId?: string
  /** The output is shown another way (a machine that could not start). */
  hideOutput?: boolean
  /** Names to show for tool ids (a teammate's `ask_teammate_1`): teammateToolLabels. */
  toolLabels?: Record<string, string>
}) {
  const id = `run-step-${index}`
  switch (step.type) {
    case 'memory_recall':
      return (
        <>
          <div className="text-sm" data-testid={`${id}-summary`}>{memoryRecallSummary(step)}</div>
          <RecalledMemories step={step} index={index} agentId={agentId} />
        </>
      )
    case 'memory_save': {
      const out = obj(step.output)
      const texts: string[] = Array.isArray(out.texts) ? out.texts.filter((t: unknown) => typeof t === 'string' && t) : []
      const leftOut = memorySaveLeftOut(step)
      return (
        <>
          <div className="text-sm" data-testid={`${id}-summary`}>{memorySaveSummary(step)}</div>
          {leftOut && <div className="text-xs text-muted-foreground">{leftOut}</div>}
          {texts.length > 0 && (
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs" data-testid={`${id}-saved`}>
              {texts.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ul>
          )}
        </>
      )
    }
    case 'llm_call': {
      const context = modelCallContext(step)
      const answer = hideOutput ? null : strategyAnswerText(step)
      const reply = hideOutput || answer ? null : modelCallReply(step, toolLabels)
      return (
        <>
          {context && <div className="text-xs text-muted-foreground" data-testid={`${id}-context`}>{context}</div>}
          {answer && <ExpandableText text={answer} markdown testId={`${id}-answer`} />}
          {reply && <ExpandableText text={reply} testId={`${id}-reply`} />}
        </>
      )
    }
    case 'tool_call': {
      // A memory lookup the model made reads like the run's own lookup:
      // what it searched for and the memories, as plain sentences.
      if (obj(step.input).tool === 'recall_memory') {
        const texts = hideOutput ? null : recalledByTool(step)
        const result = hideOutput ? null : memoryLookupResult(step)
        return (
          <>
            <div className="text-sm" data-testid={`${id}-summary`}>{memoryLookupSummary(step)}</div>
            {result && <div className="text-xs text-muted-foreground" data-testid={`${id}-result`}>{result}</div>}
            {texts ? (
              <ul className="mt-1 space-y-0.5 text-sm" data-testid={`${id}-memories`}>
                {texts.map((t, i) => (
                  <li key={i}>{t}</li>
                ))}
              </ul>
            ) : (
              !hideOutput && !result && <StepOutputValue output={step.output} testId={`${id}-output`} />
            )}
          </>
        )
      }
      // A save the model made: what it saved and what became of it, not the
      // tool's answer to the model (that stays under "Raw data").
      if (obj(step.input).tool === 'store_memory') {
        const summary = hideOutput ? null : memoryStoreSummary(step)
        if (summary) {
          const params = obj(obj(step.input).parameters ?? obj(step.input).arguments)
          const content = typeof params.content === 'string' ? params.content.trim() : ''
          return (
            <>
              <div className="text-sm" data-testid={`${id}-summary`}>{summary}</div>
              {content && <ExpandableText text={content} testId={`${id}-saved`} />}
            </>
          )
        }
      }
      const call = toolCallOf(step)
      return (
        <>
          {call && (
            <>
              <div className="font-mono text-xs font-medium" data-testid={`${id}-tool`}>{call.tool}</div>
              {call.params.length > 0 && (
                <dl className="grid grid-cols-[auto_1fr] gap-x-2 text-xs" data-testid={`${id}-params`}>
                  {call.params.map(([label, value]) => (
                    <div key={label} className="contents">
                      <dt className="text-muted-foreground">{label}</dt>
                      <dd className="min-w-0 [overflow-wrap:anywhere]">{value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </>
          )}
          {/* A hosted machine's call: which machine ran it, and a command's answer as output, errors and exit code (runner-step.tsx). */}
          <StepMachineLine machine={step.machine} testId={`${id}-machine`} />
          {/* An editor tool (ACP): the call ran on the user's machine, through their editor. */}
          {obj(step.input).ranIn === 'editor' && (
            <div className="text-xs text-muted-foreground" data-testid={`${id}-ran-in-editor`}>Ran in your editor</div>
          )}
          {/* A tool search, a tool's details or a base64 file read for a person (tool-result-view.tsx); the raw output stays under "Raw data". */}
          {!hideOutput &&
            (hasToolResultView(step) ? (
              <ToolResultView step={step} testId={id} />
            ) : shellResultOf(step.output) ? (
              <ShellOutput result={shellResultOf(step.output)!} testId={`${id}-shell`} />
            ) : (
              <StepOutputValue output={step.output} testId={`${id}-output`} />
            ))}
        </>
      )
    }
    default: {
      const input = obj(step.input)
      const fields = Object.entries(input)
        .filter(([, v]) => v !== null && v !== undefined && v !== '')
        .map(([k, v]) => `${labelOf(k)}: ${valueText(v, 80)}`)
      return (
        <>
          {fields.length > 0 && <div className="truncate text-xs text-muted-foreground">{fields.join(' · ')}</div>}
          {!hideOutput && <StepOutputValue output={step.output} testId={`${id}-output`} />}
        </>
      )
    }
  }
}
