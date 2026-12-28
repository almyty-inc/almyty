/**
 * Who caught what, at the top of a panel run.
 *
 * A panel is several models, often from different labs, reading the same
 * material. The judge lists each finding of its combined answer and which
 * reviewers raised it, each credit with a quote from that reviewer's own
 * answer; the backend keeps a credit only when the quote is really there
 * and states the point (backend strategies/judging.ts splitFindings and
 * strategies/attribution.ts, kept on the judge step as `findings` and
 * `reviewers`). This draws that as a comparison: one row per finding, one
 * column per reviewer, a mark where that reviewer raised it, and a finding
 * only one of them raised, with every other answer checked and not making
 * it (`exclusive`), called out ("Only Dutch and EU law caught this").
 * Opening a finding shows the quotes behind its marks.
 *
 * The most telling findings come first (one reviewer alone, then the
 * must-change ones), at most TOP_FINDINGS of them, with the rest a click
 * away. A credit the backend could not confirm is shown as a "?" and never
 * makes a finding "only X". A run whose judge gave no list shows nothing
 * here rather than a guess. On a phone each finding is a line of its own
 * with who raised it.
 */
import { useState } from 'react'
import { Check } from 'lucide-react'

import { cn } from '@/lib/utils'
import type { AgentRun, AgentRunStep } from '@/types'

export interface PanelReviewer {
  label: string
  roleKey?: string
  model?: string
}

export interface PanelFinding {
  finding: string
  source?: string
  priority?: 'high'
  raisedBy: string[]
  unconfirmed?: string[]
  quotes?: Record<string, string>
  /** Every other reviewer's answer was checked and does not make this point. */
  exclusive?: true
}

export interface PanelMemoNote {
  source: string
  said: string
  backedBy: string[]
}

/** How many findings show before "Show all". */
export const TOP_FINDINGS = 8

/**
 * The reviewers and findings of a run's panel judge, or null when there is
 * nothing to compare: no judged panel, no list, or a list that names no
 * reviewer of this panel (those names are dropped, not guessed at).
 */
export function panelFindingsOf(
  run: Pick<AgentRun, 'steps'>,
): { reviewers: PanelReviewer[]; findings: PanelFinding[]; memoNotes: PanelMemoNote[] } | null {
  const steps: AgentRunStep[] = Array.isArray(run.steps) ? run.steps : []
  const judge = [...steps].reverse().find((s) => s.type === 'judge' && (s.output as any)?.strategy === 'panel')
  const out = (judge?.output ?? {}) as any
  const reviewers: PanelReviewer[] = Array.isArray(out.reviewers)
    ? out.reviewers
        .filter((r: any) => r && typeof r.label === 'string' && r.label.trim())
        .map((r: any) => ({ label: r.label, ...(typeof r.roleKey === 'string' ? { roleKey: r.roleKey } : {}), ...(typeof r.model === 'string' && r.model ? { model: r.model } : {}) }))
    : []
  if (reviewers.length < 2 || !Array.isArray(out.findings)) return null
  const known = new Set(reviewers.map((r) => r.label))
  const names = (list: unknown): string[] => (Array.isArray(list) ? list.filter((n: unknown): n is string => typeof n === 'string' && known.has(n)) : [])
  const findings: PanelFinding[] = out.findings
    .filter((f: any) => f && typeof f.finding === 'string' && f.finding.trim() && Array.isArray(f.raisedBy))
    .map((f: any) => {
      const raisedBy = names(f.raisedBy)
      const unconfirmed = names(f.unconfirmed).filter((n) => !raisedBy.includes(n))
      const quotes: Record<string, string> = {}
      if (f.quotes && typeof f.quotes === 'object') {
        for (const n of [...raisedBy, ...unconfirmed]) if (typeof f.quotes[n] === 'string' && f.quotes[n].trim()) quotes[n] = f.quotes[n].trim()
      }
      return {
        finding: f.finding.trim(),
        ...(typeof f.source === 'string' && f.source.trim() ? { source: f.source.trim() } : {}),
        ...(f.priority === 'high' ? { priority: 'high' as const } : {}),
        raisedBy,
        ...(unconfirmed.length ? { unconfirmed } : {}),
        ...(Object.keys(quotes).length ? { quotes } : {}),
        ...(f.exclusive === true && raisedBy.length === 1 ? { exclusive: true as const } : {}),
      }
    })
    .filter((f: PanelFinding) => f.raisedBy.length > 0 || (f.unconfirmed?.length ?? 0) > 0)
  const memoNotes: PanelMemoNote[] = Array.isArray(out.memoNotes)
    ? out.memoNotes.filter((n: any) => n && typeof n.said === 'string' && typeof n.source === 'string').map((n: any) => ({ source: n.source, said: n.said, backedBy: names(n.backedBy) }))
    : []
  return findings.length ? { reviewers, findings, memoNotes } : null
}

/**
 * "Only Dutch and EU law caught this", for a finding one reviewer of several
 * raised and the backend checked every other reviewer's whole answer for
 * (`exclusive`), with no unconfirmed credit beside it; null otherwise. One
 * mark alone is not enough: run 8399e189 showed "Only Dutch and EU law" on
 * a point Northgate side had also made.
 */
export function onlyOneCaught(finding: PanelFinding, reviewers: number): string | null {
  return reviewers > 1 && finding.exclusive === true && finding.raisedBy.length === 1 && !finding.unconfirmed?.length
    ? `Only ${finding.raisedBy[0]} caught this`
    : null
}

/** The findings in the order they show: one reviewer alone first, then the must-change ones, then the rest, each group in the judge's order. */
export function orderFindings(findings: PanelFinding[], reviewers: number): PanelFinding[] {
  // One mark alone ranks first whether or not "only" could be checked.
  const alone = (f: PanelFinding) => reviewers > 1 && f.raisedBy.length === 1 && !f.unconfirmed?.length
  const rank = (f: PanelFinding) => (alone(f) ? 0 : f.priority === 'high' ? 1 : 2)
  return findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i)
    .map(({ f }) => f)
}

function Quotes({ finding, testId }: { finding: PanelFinding; testId: string }) {
  const who = [...finding.raisedBy, ...(finding.unconfirmed ?? [])].filter((n) => finding.quotes?.[n])
  if (!who.length) return null
  return (
    <ul className="mt-1.5 space-y-1 text-xs text-muted-foreground" data-testid={testId}>
      {who.map((n) => (
        <li key={n}>
          <span className="font-medium text-foreground">{n}:</span> “{finding.quotes![n]}”
          {finding.unconfirmed?.includes(n) && <span className="ml-1">(quoted, not confirmed)</span>}
        </li>
      ))}
    </ul>
  )
}

function FindingText({ finding, open, onToggle, testId }: { finding: PanelFinding; open: boolean; onToggle: () => void; testId: string }) {
  const hasQuotes = !!finding.quotes && Object.keys(finding.quotes).length > 0
  return (
    <>
      {hasQuotes ? (
        <button
          type="button"
          className="text-left font-medium underline decoration-dotted underline-offset-4 hover:decoration-solid"
          aria-expanded={open}
          onClick={onToggle}
          data-testid={testId}
        >
          {finding.finding}
        </button>
      ) : (
        <span className="font-medium">{finding.finding}</span>
      )}
      {finding.source && <span className="ml-1.5 whitespace-nowrap text-xs text-muted-foreground">{finding.source}</span>}
    </>
  )
}

export function PanelFindings({ run }: { run: Pick<AgentRun, 'steps'> }) {
  const [showAll, setShowAll] = useState(false)
  const [open, setOpen] = useState<Set<number>>(new Set())
  const read = panelFindingsOf(run)
  if (!read) return null
  const { reviewers, memoNotes } = read
  const ordered = orderFindings(read.findings, reviewers.length)
  const shown = showAll ? ordered : ordered.slice(0, TOP_FINDINGS)
  const toggle = (i: number) =>
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(i)) next.delete(i)
      else next.add(i)
      return next
    })
  return (
    <section data-testid="panel-findings">
      <h4 className="text-sm font-semibold">Who caught what</h4>
      <p className="mb-2 text-xs text-muted-foreground">
        {reviewers.length} reviewers read the same material. A mark is a finding that reviewer raised, checked against its own words: open a finding to see the quotes.
      </p>

      {/* Wide screens: a finding per row, a reviewer per column. */}
      <div className="hidden overflow-x-auto rounded-lg border bg-card sm:block">
        <table className="w-full text-sm" data-testid="panel-findings-table">
          <thead>
            <tr className="border-b text-left align-bottom">
              <th className="px-3 py-2 text-xs font-medium text-muted-foreground">Finding</th>
              {reviewers.map((r) => (
                <th key={r.label} className="px-3 py-2 text-center" data-testid="panel-reviewer">
                  <span className="block text-xs font-medium">{r.label}</span>
                  {r.model && <span className="block font-mono text-[0.6875rem] font-normal text-muted-foreground">{r.model}</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((f, i) => {
              const only = onlyOneCaught(f, reviewers.length)
              return (
                <tr key={i} className={cn('border-b last:border-0', only && 'bg-info-subtle')} data-testid={`panel-finding-${i}`}>
                  <td className="px-3 py-2 align-top">
                    <FindingText finding={f} open={open.has(i)} onToggle={() => toggle(i)} testId={`panel-finding-${i}-toggle`} />
                    {only && <span className="block text-xs font-medium text-info" data-testid={`panel-finding-${i}-only`}>{only}</span>}
                    {open.has(i) && <Quotes finding={f} testId={`panel-finding-${i}-quotes`} />}
                  </td>
                  {reviewers.map((r) => (
                    <td key={r.label} className="px-3 py-2 text-center align-top">
                      {f.raisedBy.includes(r.label) ? (
                        <span title={f.quotes?.[r.label] ? `${r.label}: “${f.quotes[r.label]}”` : undefined}>
                          <Check className="mx-auto h-4 w-4 text-success" aria-label={`Raised by ${r.label}`} />
                        </span>
                      ) : f.unconfirmed?.includes(r.label) ? (
                        <span
                          className="text-muted-foreground"
                          aria-label={`Quoted, not confirmed: ${r.label}`}
                          title={f.quotes?.[r.label] ? `Quoted, not confirmed. ${r.label}: “${f.quotes[r.label]}”` : 'Quoted, not confirmed'}
                        >
                          ?
                        </span>
                      ) : (
                        <span className="text-muted-foreground" aria-label={`Not raised by ${r.label}`}>-</span>
                      )}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* A phone: each finding with who raised it. */}
      <ul className="space-y-2 sm:hidden" data-testid="panel-findings-list">
        {shown.map((f, i) => {
          const only = onlyOneCaught(f, reviewers.length)
          return (
            <li key={i} className={cn('rounded-lg border bg-card p-3 text-sm', only && 'bg-info-subtle')}>
              <FindingText finding={f} open={open.has(i)} onToggle={() => toggle(i)} testId={`panel-finding-${i}-toggle-list`} />
              <span className={cn('block text-xs', only ? 'font-medium text-info' : 'text-muted-foreground')}>
                {only ?? `Raised by ${[...f.raisedBy, ...(f.unconfirmed ?? []).map((n) => `${n}?`)].join(', ')}`}
              </span>
              {open.has(i) && <Quotes finding={f} testId={`panel-finding-${i}-quotes-list`} />}
            </li>
          )
        })}
      </ul>

      {ordered.length > TOP_FINDINGS && (
        <button
          type="button"
          className="mt-2 text-xs font-medium text-primary hover:underline"
          onClick={() => setShowAll((v) => !v)}
          data-testid="panel-findings-show-all"
        >
          {showAll ? `Show the top ${TOP_FINDINGS}` : `Show all ${ordered.length} findings`}
        </button>
      )}

      {memoNotes.length > 0 && (
        <details className="mt-2 text-xs text-muted-foreground" data-testid="panel-memo-notes">
          <summary className="cursor-pointer">
            {memoNotes.length === 1 ? '1 sentence in the answer goes further than the quotes' : `${memoNotes.length} sentences in the answer go further than the quotes`}
          </summary>
          <ul className="mt-1 space-y-1">
            {memoNotes.map((n, i) => (
              <li key={i}>
                Clause {n.source}: “{n.said.replace(/\*\*/g, '')}” The quotes back {n.backedBy.join(', ') || 'no one'}.
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  )
}