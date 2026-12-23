/**
 * Verify-step rendering for the run transcript. The autonomous verifier records
 * `verify` steps (final-output gate revisions + advisory mid-run checks) and a
 * run-level `metadata.verify` verdict; these surface the loop's self-correction
 * so a run reads as "drafted → refuted → revised" instead of an opaque result.
 */
import { CheckCircle2, XCircle, ShieldCheck, ShieldAlert } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { costsOf, costsTitle, formatCosts, formatDuration } from '@/lib/format'
import type { AgentRun, AgentRunStep } from '@/types'
import { StepRoleLine, checkerModel, checkerName, checkersWithSpend, useProviderLabel, type CheckerSpend } from './run-roles'
import { pluralized } from '@/lib/utils'
import { STEP_NAMES } from '../step-values'
import { plainText } from './step-body'
import { FailedClaims, type ClaimNote } from './failed-claims'

/**
 * One wording for a check everywhere a run is shown (the runs list, the run
 * view, its banner and its steps). A pass says what it means and no more:
 * the check found no mismatch with the tool results, which is not the same
 * as the answer being right. A made-up detail with nothing to compare
 * against passes. `honest-check-label.test.ts` keeps wording that makes a
 * pass sound like a correct answer from coming back.
 */
export const CHECK_PASSED = 'No contradictions found'
export const CHECK_PASSED_EXPLANATION =
  "The check compared the answer's names, dates, versions, ids, counts and labels with what the tools returned and found no mismatch. It can't confirm everything the answer says."
export const CHECK_FAILED = 'Errors found'
export const NOT_CHECKED = 'Not checked'
/** A check that passed while a checker said the answer is wrong and could not show it: worth a look, not a pass to trust. */
export const CHECK_POSSIBLE_ISSUE = 'Possible issue — check the notes'

/**
 * The states a check's verdict can be in, and the one color each has on
 * every surface that shows it: the header badge, the run banner, the
 * verify step's card and Try it's note. A failed check is red everywhere;
 * one nobody could check, or a pass a checker disputes, is amber.
 */
export type VerdictState = 'passed' | 'doubtful' | 'unchecked' | 'failed'

export const VERDICT_TONE: Record<VerdictState, { surface: string; text: string; border: string }> = {
  passed: { surface: 'border-success-border bg-success-subtle', text: 'text-success', border: 'border-success-border' },
  doubtful: { surface: 'border-warning-border bg-warning-subtle', text: 'text-warning', border: 'border-warning-border' },
  unchecked: { surface: 'border-warning-border bg-warning-subtle', text: 'text-warning', border: 'border-warning-border' },
  failed: { surface: 'border-danger-border bg-danger-subtle', text: 'text-danger', border: 'border-danger-border' },
}

/** A check's state from what it says: passed (and not disputed), disputed, not checked, or failed. */
export function verdictState({ passed, doubtful, unavailable }: { passed: boolean; doubtful?: boolean; unavailable?: boolean }): VerdictState {
  if (passed) return doubtful ? 'doubtful' : 'passed'
  return unavailable ? 'unchecked' : 'failed'
}

/**
 * What the strongest failure of a failed check is, so the note says what
 * was found: the answer contradicts itself, a checker showed where it must
 * be corrected, or it does not match what the tools returned. The run
 * records it (`metadata.verify.top`); a run that does not is read from its
 * last blocking check, whose failures come strongest first.
 */
export type CheckFailureKind = 'self_contradiction' | 'correction' | 'tool_mismatch' | 'unchecked'

export function topFailureKind(run: VerdictCarrier): CheckFailureKind {
  const recorded = run?.metadata?.verify?.top
  if (recorded === 'self_contradiction' || recorded === 'correction' || recorded === 'tool_mismatch' || recorded === 'unchecked') return recorded
  if (uncheckedAnswer(run)) return 'unchecked'
  const failures = lastBlockingCheck(run)?.output?.failures
  const top = Array.isArray(failures) ? failures[0] : null
  if (top?.code === 'self_contradiction') return 'self_contradiction'
  if (top?.field === 'answer') return 'correction'
  return 'tool_mismatch'
}

/**
 * The notes in which a checker says the answer is wrong but the platform
 * could not show it from the evidence: an item the checker put among its
 * failures (it carries why it was not counted), or a note the platform
 * read as saying so (`disputes`).
 */
export function disputedNotes(out: { notes?: unknown } | null | undefined): CheckerNote[] {
  const notes = Array.isArray(out?.notes) ? (out!.notes as CheckerNote[]) : []
  return notes.filter((n) => typeof n?.text === 'string' && n.text.trim() && (n.disputes === true || (typeof n.why === 'string' && n.why.trim() !== '')))
}

/**
 * The notes in which a checker says the answer was written without reading
 * its source ("relied on the KB-150 search excerpt without reading the full
 * article", run 7cbe80b6). The backend marks them with what was not read
 * (`unread`) when the run's tool calls do not show it opened.
 */
export function unreadNotes(out: { notes?: unknown } | null | undefined): CheckerNote[] {
  const notes = Array.isArray(out?.notes) ? (out!.notes as CheckerNote[]) : []
  return notes.filter((n) => typeof n?.unread === 'string' && n.unread.trim() && typeof n.text === 'string' && n.text.trim())
}

/** Whether a check that passed still needs a look: a checker disputes the answer, or says its source was not read. */
export function possibleIssue(out: { notes?: unknown } | null | undefined): boolean {
  return disputedNotes(out).length > 0 || unreadNotes(out).length > 0
}

function listed(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/**
 * What the checkers say was not read, in one line: "The answer was written
 * without reading KB-150 in full (noted by Moonshot, DeepSeek and Amazon)."
 * Null when no note says so.
 */
export function unreadLine(out: { notes?: unknown } | null | undefined): string | null {
  const notes = unreadNotes(out)
  if (notes.length === 0) return null
  const sources = Array.from(new Set(notes.map((n) => n.unread!.trim())))
  const who = Array.from(new Set(notes.map((n) => n.checker?.trim()).filter((c): c is string => !!c)))
  const what = sources.map((s) => (/^the /i.test(s) ? s : `${s} in full`))
  return `The answer was written without reading ${listed(what)}${who.length ? ` (noted by ${listed(who)})` : ''}.`
}

/** Checker notes with the ones that matter first: disputes of the answer and unread sources, then the rest in their order. */
export function notesByWeight<N extends CheckerNote>(notes: N[]): N[] {
  const weight = (n: N) => (n.disputes === true || (typeof n.why === 'string' && n.why.trim() !== '') ? 0 : typeof n.unread === 'string' && n.unread.trim() ? 1 : 2)
  return notes.map((n, i) => ({ n, i })).sort((a, b) => weight(a.n) - weight(b.n) || a.i - b.i).map(({ n }) => n)
}

/** A quoted claim as prose: the answer's markdown marks ("**Yes**", "*Correction:*", `code`) taken out. */
export function quotedText(text: string): string {
  return plainText(text)
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=$|[\s).,:;!?])/g, '$1$2')
    .replace(/\*\*/g, '')
    .trim()
}

/** A verdict finding: what the platform found itself, or tool data a checker cited and the platform confirmed. */
interface VerifyFailure {
  rule?: string
  evidence?: string
  checker?: string
  claim?: string
  /** The checker's own words for a finding the platform verified. */
  reason?: string
  field?: string
}

/** What else a checker said: shown on the run only, never deciding the verdict. */
interface CheckerNote {
  checker?: string
  text?: string
  claim?: string
  /** For a failure the platform could not show, why it is a note; for a hidden note, what in the tool results shows it false. */
  why?: string
  /** The checker says the answer is wrong, and the platform could not show it. */
  disputes?: boolean
  /** What the checker says the answer was written without reading ("KB-150"). */
  unread?: string
  evidence?: string
}

interface CheckerVerdict {
  checker?: string
  verdict?: string
  error?: string
  note?: string
}

/** Each checker of a check on its own line: its vendor and model, its tokens and its cost. */
function CheckerSpendList({ checkers }: { checkers: CheckerSpend[] }) {
  const providerLabel = useProviderLabel(true)
  return (
    <ul className="mt-2 space-y-0.5" data-testid="verify-checker-spend">
      {checkers.map((c, i) => {
        const model = checkerModel(c)
        const input = Number(c.tokens?.input) || 0
        const output = Number(c.tokens?.output) || 0
        const spent = Object.keys(costsOf(c)).length > 0
        return (
          <li key={i} className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground" data-testid="verify-checker-spend-line">
            <span className="font-medium text-foreground">{checkerName(c, providerLabel) ?? `Checker ${i + 1}`}</span>
            {model && <span className="font-mono">{model}</span>}
            {input || output ? <span>{input.toLocaleString()} in / {output.toLocaleString()} out</span> : null}
            {spent && <span className="font-mono" title={costsTitle(c.costs, c.cost)}>{formatCosts(c.costs, c.cost)}</span>}
          </li>
        )
      })}
    </ul>
  )
}
/** Distinct card for a `verify` step inside a run's step list. */
export function VerifyStepCard({ step, index }: { step: AgentRunStep; index: number }) {
  const out = step.output || {}
  const passed = out.verdict === 'pass'
  // No checker gave a verdict: the answer was not checked, nothing was found wrong.
  const unavailable = !passed && out.unavailable === true
  const advisory = out.advisory === true || step.input?.mode === 'mid_loop'
  // A check that only reports blocks nothing: the answer goes out either way.
  const blocking = !advisory && out.reportOnly !== true
  const failures: VerifyFailure[] = Array.isArray(out.failures) ? out.failures : []
  const notes: CheckerNote[] = notesByWeight(Array.isArray(out.notes) ? out.notes.filter((n: CheckerNote) => typeof n?.text === 'string' && n.text.trim()) : [])
  const hiddenNotes: CheckerNote[] = Array.isArray(out.hiddenNotes) ? out.hiddenNotes.filter((n: CheckerNote) => typeof n?.text === 'string' && n.text.trim()) : []
  const checkers: CheckerVerdict[] = Array.isArray(out.checkers) ? out.checkers : []
  const checkerLines = checkers.filter((c) => c?.error || c?.note)
  const inputTokens = Number(step.tokens?.input) || 0
  const spending = checkersWithSpend(step)
  // Passed, but a checker said the answer is wrong and it could not be shown, or that its source was not read: not green.
  const doubtful = passed && possibleIssue(out)
  const unread = doubtful ? unreadLine(out) : null
  const tone = VERDICT_TONE[verdictState({ passed, doubtful, unavailable })]

  return (
    // Same frame as the other steps: number and badges, then the findings,
    // which take the full width below the header on a phone.
    <div
      data-testid={`verify-step-${index}`}
      className={`flex flex-wrap items-start gap-x-3 gap-y-2 rounded-lg border p-3 text-sm sm:flex-nowrap ${tone.surface}`}
    >
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-card text-xs font-semibold tabular-nums text-foreground" aria-label={`Step ${index + 1}`}>{index + 1}</span>
        {passed && !doubtful ? (
          <ShieldCheck className={`h-4 w-4 ${tone.text}`} aria-hidden />
        ) : (
          <ShieldAlert className={`h-4 w-4 ${tone.text}`} aria-hidden />
        )}
        <Badge variant="outline">{STEP_NAMES.verify}</Badge>
        {advisory && <Badge variant="outline">mid-run</Badge>}
        {blocking && <Badge variant="outline">blocking</Badge>}
        {typeof out.revision === 'number' && (
          <Badge variant="outline">revision {out.revision}</Badge>
        )}
      </div>
      <div className="order-last min-w-0 flex-1 basis-full space-y-0.5 sm:order-none sm:basis-auto">
        <StepRoleLine step={step} />
        <div className="text-xs font-medium">
          {doubtful
            ? CHECK_POSSIBLE_ISSUE
            : passed
            ? CHECK_PASSED
            : unavailable
              ? `${NOT_CHECKED}: no checker gave a verdict`
              : advisory
                ? 'Flagged issues (advisory)'
                : CHECK_FAILED}
          {out.exhausted ? ' — revision budget exhausted' : ''}
        </div>
        {passed && !doubtful && !advisory && (
          <p className="text-[11px] text-muted-foreground" data-testid="verify-pass-explanation">
            {CHECK_PASSED_EXPLANATION}
          </p>
        )}
        {unread && (
          <p className="text-xs text-foreground" data-testid="verify-unread">
            {unread}
          </p>
        )}
        {/* Each claim once, a row per checker with its verdict and its own reason. */}
        {failures.length > 0 && !unavailable && <FailedClaims failures={failures} checkers={checkers} notes={notes as ClaimNote[]} />}
        {notes.length > 0 && (
          <div className="mt-2" data-testid="checker-notes">
            <div className="text-xs font-medium">Checker notes</div>
            <ul className="mt-1 space-y-0.5">
              {notes.map((n, i) => (
                <li key={i} className="text-xs text-muted-foreground">
                  {n.claim ? <span>“{quotedText(n.claim)}”: </span> : null}
                  <span className="text-foreground">{n.text}</span>
                  {n.checker ? ` (${n.checker})` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        {hiddenNotes.length > 0 && (
          // What a checker said that the tool results show is false: not shown as a note, kept here so a reviewer can audit it.
          <details className="mt-2" data-testid="hidden-checker-notes">
            <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
              Hidden: proven false by the tool results ({hiddenNotes.length})
            </summary>
            <ul className="mt-1 space-y-0.5">
              {hiddenNotes.map((n, i) => (
                <li key={i} className="text-xs text-muted-foreground">
                  <span className="line-through">{n.text}</span>
                  {n.why ? ` — ${n.why}` : ''}
                  {n.checker ? ` (${n.checker})` : ''}
                </li>
              ))}
            </ul>
          </details>
        )}
        {checkerLines.length > 0 && (
          <ul className="mt-1 space-y-0.5" data-testid="verify-checker-notes">
            {checkerLines.map((c, i) => (
              <li key={i} className="text-xs text-muted-foreground">
                {c.checker ? `${c.checker}: ` : ''}
                {c.error ?? c.note}
                {c.error && c.note ? ` (${c.note})` : ''}
              </li>
            ))}
          </ul>
        )}
        {/* Each checker on its model, with what it read, wrote and cost: the step's figures are their sums. */}
        {spending.length > 0 && <CheckerSpendList checkers={spending} />}
      </div>
      <div className="ml-auto text-xs text-muted-foreground shrink-0 text-right tabular-nums">
        {step.duration ? formatDuration(step.duration) : ''}
        {Object.keys(costsOf(step)).length ? <span title={costsTitle(step.costs, step.cost)}>{` / ${formatCosts(step.costs, step.cost)}`}</span> : ''}
        {/* What the checker read: the evidence is most of it, and it is paid again on every check. */}
        {inputTokens > 0 && <div data-testid="verify-input-tokens">{pluralized(inputTokens, 'token')} read</div>}
      </div>
    </div>
  )
}

/**
 * Run-level check banner, from `run.metadata.verify` (or, when a run did not
 * record one, its last blocking check), with the first reason when the
 * check did not pass.
 */
export function VerifySummary({ run }: { run: AgentRun }) {
  const v = run.metadata?.verify ?? (unverifiedAnswer(run) ? { verdict: 'fail', exhausted: true } : null)
  if (!v) return null
  const passed = v.verdict === 'pass'
  const unavailable = !passed && uncheckedAnswer(run)
  const check = lastBlockingCheck(run)?.output
  // Passed, but a checker said the answer is wrong and it could not be shown, or that its source was not read: not green.
  const doubtful = passed && possibleIssue(check)
  const revisions = typeof v.revisions === 'number' ? v.revisions : 0
  // A failed check whose checkers named the claim: each claim once with a row per checker, in place of the first reason.
  const failures: VerifyFailure[] = !passed && !unavailable && Array.isArray(check?.failures) ? check.failures : []
  const grouped = failures.some((f) => f?.claim && f?.checker)
  const reason = passed ? (doubtful ? unreadLine(check) ?? '' : '') : grouped ? '' : firstReason(run)
  const tone = VERDICT_TONE[verdictState({ passed, doubtful, unavailable })]

  return (
    <div
      data-testid="verify-summary"
      className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${tone.surface} ${tone.text}`}
    >
      {passed && !doubtful ? <CheckCircle2 className="h-4 w-4 shrink-0" /> : unavailable || doubtful ? <ShieldAlert className="h-4 w-4 shrink-0" /> : <XCircle className="h-4 w-4 shrink-0" />}
      <div className="min-w-0 space-y-0.5">
        <div className="flex flex-wrap items-center gap-x-2">
          <span className="font-medium">{doubtful ? CHECK_POSSIBLE_ISSUE : passed ? CHECK_PASSED : unavailable ? NOT_CHECKED : CHECK_FAILED}</span>
          {revisions > 0 && <span>· {pluralized(revisions, 'revision')}</span>}
          {v.exhausted && <span>· budget exhausted</span>}
        </div>
        {passed && !doubtful && <div data-testid="verify-summary-explanation">{CHECK_PASSED_EXPLANATION}</div>}
        {reason && <div data-testid="verify-summary-reason">{reason}</div>}
        {grouped && (
          <div className="text-foreground">
            <FailedClaims failures={failures} checkers={Array.isArray(check?.checkers) ? check.checkers : []} notes={notesByWeight(Array.isArray(check?.notes) ? check.notes : [])} />
          </div>
        )}
      </div>
    </div>
  )
}

/** The first reason a check did not pass: the one the run recorded, else the last blocking check's first failure. */
function firstReason(run: VerdictCarrier): string {
  const recorded = run?.metadata?.verify?.reason
  if (typeof recorded === 'string' && recorded.trim()) return recorded.trim()
  const failures = lastBlockingCheck(run)?.output?.failures
  const first = Array.isArray(failures) ? failures.find((f: any) => typeof f?.rule === 'string' && f.rule.trim()) : null
  return first ? String(first.rule).trim() : ''
}

type VerdictCarrier = {
  status?: string
  metadata?: Record<string, any> | null
  steps?: Array<{ type?: string; input?: any; output?: any }> | null
} | null | undefined

function lastBlockingCheck(run: VerdictCarrier) {
  const steps = Array.isArray(run?.steps) ? run!.steps! : []
  return [...steps]
    .reverse()
    .find((s) => s?.type === 'verify' && s.output?.advisory !== true && s.input?.mode !== 'mid_loop')
}

/**
 * Whether a finished run's answer went out without passing its check: the
 * checkers failed it (by default the check only reports; with revising on,
 * they still failed it when the revisions ran out), or no checker could
 * give a verdict. The run records that in `metadata.verify`; a run checked
 * in patch mode only in its last blocking `verify` step, so both are read.
 */
export function unverifiedAnswer(run: VerdictCarrier): boolean {
  if (!run || (run.status && run.status !== 'completed')) return false
  const v = run.metadata?.verify
  if (v && typeof v.verdict === 'string') return v.verdict !== 'pass'
  const last = lastBlockingCheck(run)
  return !!last && last.output?.verdict !== 'pass' && (last.output?.exhausted === true || last.output?.unavailable === true || last.output?.reportOnly === true)
}

/** Whether the answer went out unchecked: no checker could give a verdict on it. Nothing was found wrong with it. */
export function uncheckedAnswer(run: VerdictCarrier): boolean {
  if (!unverifiedAnswer(run)) return false
  const v = run?.metadata?.verify
  if (v && typeof v.verdict === 'string') return v.unavailable === true
  return lastBlockingCheck(run)?.output?.unavailable === true
}

/** True in both modes: the check reports, or the revisions ran out. Worded from the check's strongest failure. */
export const UNVERIFIED_LINES: Record<CheckFailureKind, string> = {
  self_contradiction: `${CHECK_FAILED}: the answer contradicts itself.`,
  correction: `${CHECK_FAILED}: a checker showed where the answer must be corrected, from the request, the tool results or today's date.`,
  tool_mismatch: `${CHECK_FAILED}: the check found things in this answer that don't match what the tools returned.`,
  unchecked: `${NOT_CHECKED}: the check could not be done, so no checker gave a verdict on this answer.`,
}

/**
 * The marker on an answer that went out without passing its check.
 * `compact` is the badge for a row in a list; otherwise a line above the answer.
 */
export function UnverifiedNote({ run, compact, className = '' }: { run: unknown; compact?: boolean; className?: string }) {
  if (!unverifiedAnswer(run as VerdictCarrier)) return null
  const unchecked = uncheckedAnswer(run as VerdictCarrier)
  const line = UNVERIFIED_LINES[unchecked ? 'unchecked' : topFailureKind(run as VerdictCarrier)]
  const tone = VERDICT_TONE[unchecked ? 'unchecked' : 'failed']
  if (compact) {
    return (
      <Badge
        variant="outline"
        title={line}
        data-testid="unverified-badge"
        className={`ml-1 gap-1 whitespace-nowrap ${tone.border} ${tone.text} ${className}`}
      >
        <ShieldAlert className="h-3 w-3" aria-hidden />
        {unchecked ? NOT_CHECKED : CHECK_FAILED}
      </Badge>
    )
  }
  return (
    <div
      role="note"
      data-testid="unverified-note"
      className={`flex items-start gap-2 rounded-lg border ${tone.surface} p-2 text-xs text-foreground ${className}`}
    >
      <ShieldAlert className={`h-4 w-4 shrink-0 ${tone.text}`} aria-hidden />
      <span>{line}</span>
    </div>
  )
}
