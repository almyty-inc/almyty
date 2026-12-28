/**
 * Who caught what, at the top of a panel run.
 *
 * A panel is several models, often from different labs, reading the same
 * material. The judge lists each finding of its combined answer and which
 * reviewers raised it (backend strategies/judging.ts splitFindings, kept
 * on the judge step as `findings` and `reviewers`). This draws that as a
 * comparison: one row per finding, one column per reviewer, a mark where
 * that reviewer raised it, and a finding only one of them raised called
 * out ("Only Dutch and EU law caught this"). A run whose judge gave no
 * list shows nothing here rather than a guess. On a phone each finding is
 * a line of its own with who raised it.
 */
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
  raisedBy: string[]
}

/**
 * The reviewers and findings of a run's panel judge, or null when there is
 * nothing to compare: no judged panel, no list, or a list that names no
 * reviewer of this panel (those names are dropped, not guessed at).
 */
export function panelFindingsOf(run: Pick<AgentRun, 'steps'>): { reviewers: PanelReviewer[]; findings: PanelFinding[] } | null {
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
  const findings: PanelFinding[] = out.findings
    .filter((f: any) => f && typeof f.finding === 'string' && f.finding.trim() && Array.isArray(f.raisedBy))
    .map((f: any) => ({
      finding: f.finding.trim(),
      ...(typeof f.source === 'string' && f.source.trim() ? { source: f.source.trim() } : {}),
      raisedBy: f.raisedBy.filter((n: unknown) => typeof n === 'string' && known.has(n)),
    }))
    .filter((f: PanelFinding) => f.raisedBy.length > 0)
  return findings.length ? { reviewers, findings } : null
}

/** "Only Dutch and EU law caught this", for a finding one reviewer of several raised; null otherwise. */
export function onlyOneCaught(finding: PanelFinding, reviewers: number): string | null {
  return reviewers > 1 && finding.raisedBy.length === 1 ? `Only ${finding.raisedBy[0]} caught this` : null
}

export function PanelFindings({ run }: { run: Pick<AgentRun, 'steps'> }) {
  const read = panelFindingsOf(run)
  if (!read) return null
  const { reviewers, findings } = read
  return (
    <section data-testid="panel-findings">
      <h4 className="text-sm font-semibold">Who caught what</h4>
      <p className="mb-2 text-xs text-muted-foreground">
        {reviewers.length} reviewers read the same material. A mark is a finding that reviewer raised.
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
            {findings.map((f, i) => {
              const only = onlyOneCaught(f, reviewers.length)
              return (
                <tr key={i} className={cn('border-b last:border-0', only && 'bg-info-subtle')} data-testid={`panel-finding-${i}`}>
                  <td className="px-3 py-2 align-top">
                    <span className="font-medium">{f.finding}</span>
                    {f.source && <span className="ml-1.5 whitespace-nowrap text-xs text-muted-foreground">{f.source}</span>}
                    {only && <span className="block text-xs font-medium text-info" data-testid={`panel-finding-${i}-only`}>{only}</span>}
                  </td>
                  {reviewers.map((r) => (
                    <td key={r.label} className="px-3 py-2 text-center align-top">
                      {f.raisedBy.includes(r.label) ? (
                        <Check className="mx-auto h-4 w-4 text-success" aria-label={`Raised by ${r.label}`} />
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
        {findings.map((f, i) => {
          const only = onlyOneCaught(f, reviewers.length)
          return (
            <li key={i} className={cn('rounded-lg border bg-card p-3 text-sm', only && 'bg-info-subtle')}>
              <span className="font-medium">{f.finding}</span>
              {f.source && <span className="ml-1.5 whitespace-nowrap text-xs text-muted-foreground">{f.source}</span>}
              <span className={cn('block text-xs', only ? 'font-medium text-info' : 'text-muted-foreground')}>
                {only ?? `Raised by ${f.raisedBy.join(', ')}`}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
