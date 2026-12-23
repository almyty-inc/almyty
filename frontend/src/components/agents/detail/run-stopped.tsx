/**
 * Under an opened run that stopped on a limit: which limit, what to change,
 * and what it had already done ("Done before it stopped").
 */
import { formatDateTime } from '@/lib/utils'
import type { StoppedRun } from '@/lib/run-stopped'

export function RunStoppedNote({ stopped }: { stopped: StoppedRun }) {
  const partial = stopped.actions.length > 0
  return (
    <div
      role="status"
      data-testid="run-stopped"
      className={partial ? 'rounded-lg border border-warning-border bg-warning-subtle p-3 text-sm text-foreground' : 'rounded-lg border border-danger-border bg-danger-subtle p-3 text-sm text-foreground'}
    >
      <p className="font-medium">{stopped.label}</p>
      {stopped.message && <p className="mt-1 text-muted-foreground">{stopped.message}</p>}
      {partial && (
        <div className="mt-2">
          <p className="font-medium">Done before it stopped:</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5" data-testid="run-stopped-actions">
            {stopped.actions.map((a, i) => (
              <li key={i}>
                {a.name}
                {a.at && <span className="text-muted-foreground"> ({formatDateTime(a.at)})</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}
