/**
 * A failed answer check, read in three seconds: each claim the checkers
 * showed wrong once ("(2) Customer pays nothing for the return: answered
 * Yes"), the evidence once, then a row per checker with its name first,
 * its verdict and its own reason, under "3 of 4 checkers found an error".
 *
 * The staging film of 2026-12-23 (run f818950d) showed the same claim three
 * times as one long sentence each, the template "the answer says Yes, but
 * the evidence shows it must be No" in place of the checker's reason, and
 * the checker's name last, grey, in parentheses.
 */
import { Badge } from '@/components/ui/badge'
import { plainText } from './step-body'

/** A verdict finding as the verify step records it. */
export interface ClaimFailure {
  rule?: string
  evidence?: string
  /** The source the checker named for the evidence ("KB-150"), kept apart by the backend. */
  source?: string
  checker?: string
  claim?: string
  /** The checker's own words for a finding the platform verified ("Switzerland is not among them"). */
  reason?: string
  field?: string
  code?: string
}

/** What else a checker said (the verify step's notes). */
export interface ClaimNote {
  checker?: string
  text?: string
  claim?: string
  evidence?: string
  why?: string
  disputes?: boolean
  unread?: string
}

/** One checker's verdict on the step. */
export interface ClaimChecker {
  checker?: string
  verdict?: string
  error?: string
}

/** The platform's own checks stand as a checker named this (backend answer-checks.ts CODE_CHECKER). */
export const CODE_CHECKER = 'code check'

function capitalized(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
}

/** A claim as prose: markdown marks out, one space. */
function claimText(claim: string): string {
  return plainText(claim)
    .replace(/\*\*|__/g, '')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=$|[\s).,:;!?])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()
}

/** A numbered Yes/No line of the answer: "2. Customer pays nothing for the return – Yes", "(1) Full refund: Yes". */
const NUMBERED_ANSWER = /^\(?(\d{1,2})[.)]\)?\s+(.+?)\s*[–—:-]+\s*(yes|no)[.!]?$/i

/**
 * How the card names a claim: an answered item as "(2) Customer pays
 * nothing for the return: answered Yes", any other claim in quotes.
 */
export function claimHeading(claim: string): string {
  const text = claimText(claim)
  const m = NUMBERED_ANSWER.exec(text)
  if (m) return `(${m[1]}) ${m[2].replace(/[\s:–—-]+$/, '')}: answered ${capitalized(m[3])}`
  return `“${text}”`
}

/** Which claim a failure is about: the item number of an answered item, else the claim's words. */
function claimKey(f: ClaimFailure): string {
  if (!f.claim) return `rule:${f.rule ?? ''}`
  const text = claimText(f.claim)
  const m = NUMBERED_ANSWER.exec(text)
  return m ? `item:${m[1]}` : `claim:${text.toLowerCase()}`
}

const QUOTE_KEYS = ['excerpt', 'quote', 'text', 'evidence', 'content', 'snippet', 'passage', 'body']
const SOURCE_KEYS = ['source', 'id', 'sourceId', 'doc', 'document', 'kb', 'article']
/** A JSON key leaking into the front of a checker's evidence: `excerpt":"`, `"excerpt": "`. */
const LEAKED_KEY = new RegExp(`^"?(${[...QUOTE_KEYS, ...SOURCE_KEYS].join('|')})"?\\s*:\\s*`, 'i')
/** A source id in front of a quote: "KB-150", "FAQ-12". */
const LEADING_SOURCE_ID = /^([A-Z][A-Z0-9_]*-\d+[A-Za-z0-9]*)(?=\s*[:"“,—–-]|\s*$)[\s:,—–-]*/
/** A source id after a quote, the way a checker quotes: "the passage" (KB-150). */
const TRAILING_SOURCE_ID = /^([\s\S]*?)\s*\(([A-Z][A-Z0-9_]*-\d+[A-Za-z0-9]*)\)\s*$/

function tidyQuote(text: string): string {
  return text
    .replace(/\\"/g, '"')
    .replace(/^[\s{[,"“”'‘’]+/, '')
    .replace(/[\s}\],"“”'‘’]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * A checker's evidence as the passage it quotes and the source it names,
 * apart, whichever way it came: the backend's `evidence` + `source`, JSON,
 * or a string with JSON leaking into it (`KB-150 "excerpt": "Return any
 * grinder…"`, `excerpt":"Return any grinder…`). Mirrors the backend's
 * splitEvidence (checker-findings.ts), for runs stored before it.
 */
export function parseEvidence(raw: unknown, givenSource?: string): { quote: string; source?: string } {
  const fromObject = (o: Record<string, unknown>) => {
    const quoteKey = QUOTE_KEYS.find((k) => typeof o[k] === 'string' && (o[k] as string).trim())
    if (!quoteKey) return null
    const sourceKey = SOURCE_KEYS.find((k) => (typeof o[k] === 'string' || typeof o[k] === 'number') && String(o[k]).trim())
    const inner = parseEvidence(o[quoteKey])
    const source = sourceKey ? String(o[sourceKey]).trim() : inner.source
    return { quote: inner.quote, ...(source ? { source } : {}) }
  }
  const withGiven = (r: { quote: string; source?: string }) => {
    const source = givenSource?.trim() || r.source
    return { quote: r.quote, ...(source ? { source } : {}) }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return withGiven(fromObject(raw as Record<string, unknown>) ?? { quote: '' })
  let s = String(raw ?? '').trim()
  if (/^\{[\s\S]*\}$/.test(s)) {
    try {
      const parsed = JSON.parse(s)
      const got = parsed && typeof parsed === 'object' ? fromObject(parsed) : null
      if (got) return withGiven(got)
    } catch {
      // Not JSON after all: read it as text.
    }
  }
  let source: string | undefined
  for (let i = 0; i < 6; i++) {
    s = s.replace(/^[\s{[,]+/, '')
    const id = source ? null : LEADING_SOURCE_ID.exec(s)
    if (id) {
      source = id[1]
      s = s.slice(id[0].length)
      continue
    }
    const key = LEAKED_KEY.exec(s)
    if (!key) break
    s = s.slice(key[0].length)
    if (SOURCE_KEYS.some((k) => k.toLowerCase() === key[1].toLowerCase())) {
      const value = /^"([^"]*)"\s*,?\s*/.exec(s)
      if (value) {
        source = source ?? (value[1].trim() || undefined)
        s = s.slice(value[0].length)
      }
    }
  }
  const tail = TRAILING_SOURCE_ID.exec(s)
  if (tail && tail[1].trim()) {
    s = tail[1]
    source = source ?? tail[2]
  }
  return withGiven({ quote: tidyQuote(s), ...(source ? { source } : {}) })
}

/** How the card shows a passage: its source first when the checker named one ("KB-150: Return any grinder…"). */
export function evidenceText(e: { quote: string; source?: string }): string {
  return e.source ? `${e.source}: ${e.quote}` : e.quote
}

/** Evidence as compared: the quote alone, without a source label before it, a parenthetical after it, quote marks, an ellipsis, case and spacing. */
function evidenceKey(quote: string): string {
  return quote
    .replace(/^[^:"“”\n]{1,40}:\s*/, '')
    .replace(/\s*\([^()]{1,120}\)\s*$/, '')
    .replace(/["“”'‘’]/g, '')
    .replace(/(…|\.{3})\s*$/, '')
    .replace(/[.\s]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** A piece of evidence as a failure carries it: the text, and the source when the backend kept it apart. */
export type EvidenceInput = string | { evidence?: unknown; source?: string }

/**
 * Each passage of evidence once, cleaned for reading: one the checkers
 * quote alike, or that another holds, is shown once, with its source when
 * any of them named it.
 */
export function distinctEvidence(items: EvidenceInput[]): string[] {
  const kept: Array<{ quote: string; source?: string; key: string }> = []
  for (const item of items) {
    const parsed = typeof item === 'string' || item == null ? parseEvidence(item) : parseEvidence(item.evidence, item.source)
    const key = evidenceKey(parsed.quote)
    if (!key) continue
    const holder = kept.find((k) => k.key.includes(key))
    if (holder) {
      if (!holder.source && parsed.source) holder.source = parsed.source
      continue
    }
    let source = parsed.source
    for (let i = kept.length - 1; i >= 0; i--) {
      if (key.includes(kept[i].key)) {
        source = source ?? kept[i].source
        kept.splice(i, 1)
      }
    }
    kept.push({ quote: parsed.quote, ...(source ? { source } : {}), key })
  }
  return kept.map(evidenceText)
}

/** A claim the check showed wrong, the failures about it, and the evidence once. */
export interface FailedClaim {
  key: string
  heading: string | null
  failures: ClaimFailure[]
  evidence: string[]
}

/** The failures grouped by the claim they are about, in the order the check gave them (strongest first). */
export function failedClaims(failures: ClaimFailure[]): FailedClaim[] {
  const groups = new Map<string, FailedClaim>()
  for (const f of failures) {
    const key = claimKey(f)
    const group = groups.get(key) ?? { key, heading: f.claim ? claimHeading(f.claim) : null, failures: [], evidence: [] }
    group.failures.push(f)
    groups.set(key, group)
  }
  return Array.from(groups.values()).map((g) => ({ ...g, evidence: distinctEvidence(g.failures.map((f) => ({ evidence: f.evidence, source: f.source }))) }))
}

/** A note in which a checker says the answer is wrong. */
function isDispute(n: ClaimNote): boolean {
  return n.disputes === true || (typeof n.why === 'string' && n.why.trim() !== '')
}

/**
 * Why a checker failed the claim, in its own words when it gave them: its
 * reason on the finding, else a note of its own disputing the answer
 * ("Switzerland is not among them"), else the platform's template.
 */
export function checkerReason(checker: string, failure: ClaimFailure | undefined, notes: ClaimNote[]): string {
  const own = failure?.reason?.trim()
  if (own && own !== failure?.rule) return own
  const disputed = notes.find((n) => n.checker === checker && isDispute(n) && n.text?.trim())
  if (disputed?.text) return disputed.text.trim()
  return failure?.rule?.trim() || 'found an error'
}

/** A checker row: its name, verdict and reason. */
export interface CheckerRow {
  checker: string
  verdict: 'pass' | 'fail' | 'none'
  reason: string
}

/**
 * The rows under a claim: every checker that failed it, then, under the
 * first claim, the rest of the panel with its verdict, so a pass whose own
 * notes dispute the answer reads as that, not as silence.
 */
export function checkerRows(claim: FailedClaim, checkers: ClaimChecker[], notes: ClaimNote[], first: boolean): CheckerRow[] {
  const rows: CheckerRow[] = []
  const named = new Set<string>()
  for (const f of claim.failures) {
    const who = f.checker?.trim() || 'Checker'
    if (named.has(who)) continue
    named.add(who)
    rows.push({ checker: who === CODE_CHECKER ? 'Platform check' : who, verdict: 'fail', reason: who === CODE_CHECKER ? f.rule?.trim() || 'found an error' : checkerReason(who, f, notes) })
  }
  if (!first) return rows
  for (const c of checkers) {
    const who = c.checker?.trim()
    if (!who || named.has(who) || who === CODE_CHECKER) continue
    named.add(who)
    if (c.verdict === 'pass') {
      const disputed = notes.find((n) => n.checker === who && isDispute(n) && n.text?.trim())
      rows.push({ checker: who, verdict: 'pass', reason: disputed?.text?.trim() ? `${disputed.text.trim()} (not counted: ${disputed.why ?? 'the platform could not show it'})` : 'found no error' })
    } else if (c.verdict === 'fail') {
      rows.push({ checker: who, verdict: 'fail', reason: 'found an error in another part of the answer' })
    } else {
      rows.push({ checker: who, verdict: 'none', reason: c.error?.trim() || 'gave no verdict' })
    }
  }
  return rows
}

/** "3 of 4 checkers found an error": the panel's decisive verdicts, the platform's own check aside. */
export function checkerTally(checkers: ClaimChecker[]): string | null {
  const panel = checkers.filter((c) => c.checker !== CODE_CHECKER && (c.verdict === 'pass' || c.verdict === 'fail'))
  if (panel.length === 0) return null
  const failed = panel.filter((c) => c.verdict === 'fail').length
  return panel.length === 1 ? (failed ? 'The checker found an error' : 'The checker found no error') : `${failed} of ${panel.length} checkers found an error`
}

const VERDICT_CHIP: Record<CheckerRow['verdict'], { label: string; className: string }> = {
  fail: { label: 'fail', className: 'border-danger-border bg-danger-subtle text-danger' },
  pass: { label: 'pass', className: 'border-success-border bg-success-subtle text-success' },
  none: { label: 'no verdict', className: 'border-warning-border bg-warning-subtle text-warning' },
}

/** The failed claims of a check, each once, with the evidence once and a row per checker. */
export function FailedClaims({ failures, checkers, notes }: { failures: ClaimFailure[]; checkers: ClaimChecker[]; notes: ClaimNote[] }) {
  const claims = failedClaims(failures)
  if (claims.length === 0) return null
  const tally = checkerTally(checkers)
  return (
    <div className="mt-1 space-y-2" data-testid="verify-findings">
      {tally && (
        <div className="text-xs font-medium text-foreground" data-testid="verify-tally">
          {tally}
        </div>
      )}
      {claims.map((claim, ci) => (
        <div key={claim.key} className="space-y-1" data-testid="verify-claim">
          {claim.heading && (
            <div className="text-xs font-medium text-foreground" data-testid="verify-claim-heading">
              {claim.heading}
            </div>
          )}
          <ul className="space-y-1">
            {checkerRows(claim, checkers, notes, ci === 0).map((row) => (
              <li key={row.checker} className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-xs" data-testid="verify-checker-row">
                <span className="font-medium text-foreground">{row.checker}</span>
                <Badge variant="outline" className={`px-1.5 py-0 text-[10px] ${VERDICT_CHIP[row.verdict].className}`}>
                  {VERDICT_CHIP[row.verdict].label}
                </Badge>
                <span className="min-w-0 basis-full text-muted-foreground sm:basis-0 sm:flex-1">{row.reason}</span>
              </li>
            ))}
          </ul>
          {claim.evidence.length > 0 && (
            <ul className="space-y-0.5" data-testid="verify-claim-evidence">
              {claim.evidence.map((e, i) => (
                <li key={i} className="text-[11px] text-muted-foreground">
                  Evidence: {e}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  )
}
