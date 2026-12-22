/**
 * A tool call that ran on a hosted machine, in the run view: which machine
 * ran it (and how long it took to start, when it had to), and a command's
 * answer as its standard output, standard error and exit code instead of
 * one line of escaped JSON. Hooked into step-body.tsx's tool call branch.
 */
import { Server } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import type { StepMachine } from '@/types'
import { ExpandableText } from './step-body'

/** "42 s", "1 min 5 s". */
export function coldStartText(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
}

/** "Ran on web-app", with the machine's start time when the call waited for it. */
export function StepMachineLine({ machine, testId }: { machine?: StepMachine | null; testId?: string }) {
  if (!machine || typeof machine.environmentId !== 'string') return null
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground" data-testid={testId}>
      <Server className="h-3 w-3" aria-hidden />
      <span>
        Ran on <span className="font-medium text-foreground">{machine.environment ?? 'a hosted environment'}</span>
      </span>
      {typeof machine.coldStartMs === 'number' && (
        <Badge variant="outline" className="text-[10px]" title="The machine was parked and started for this call">
          Started in {coldStartText(machine.coldStartMs)}
        </Badge>
      )}
    </div>
  )
}

export interface ShellResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

/** A command's answer (shell.exec's `{ stdout, stderr, exitCode }`), from the object or its JSON text; null for anything else. */
export function shellResultOf(output: unknown): ShellResult | null {
  let o: unknown = output
  if (typeof o === 'string') {
    const t = o.trim()
    if (!t.startsWith('{')) return null
    try {
      o = JSON.parse(t)
    } catch {
      return null
    }
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const r = o as Record<string, unknown>
  const hasStreams = typeof r.stdout === 'string' || typeof r.stderr === 'string'
  const code = typeof r.exitCode === 'number' ? r.exitCode : typeof r.code === 'number' ? r.code : null
  if (!hasStreams || (code === null && !('exitCode' in r))) return null
  return { stdout: typeof r.stdout === 'string' ? r.stdout : '', stderr: typeof r.stderr === 'string' ? r.stderr : '', exitCode: code }
}

/** Standard output, standard error and the exit code, each in its own block. */
export function ShellOutput({ result, testId }: { result: ShellResult; testId?: string }) {
  const ok = result.exitCode === 0
  return (
    <div className="space-y-1.5" data-testid={testId}>
      <div className="flex items-center gap-1.5 text-xs">
        <span className="text-muted-foreground">Exit code</span>
        <Badge variant={ok ? 'success' : 'destructive'} data-testid={testId ? `${testId}-exit` : undefined}>
          {result.exitCode ?? 'none'}
        </Badge>
      </div>
      {result.stdout.trim() && (
        <div className="space-y-0.5">
          <div className="text-xs text-muted-foreground">Output</div>
          <ExpandableText text={result.stdout.replace(/\s+$/, '')} code testId={testId ? `${testId}-stdout` : undefined} />
        </div>
      )}
      {result.stderr.trim() && (
        <div className="space-y-0.5">
          <div className="text-xs text-muted-foreground">Errors and messages</div>
          <ExpandableText text={result.stderr.replace(/\s+$/, '')} code testId={testId ? `${testId}-stderr` : undefined} />
        </div>
      )}
      {!result.stdout.trim() && !result.stderr.trim() && <div className="text-xs text-muted-foreground">No output.</div>}
    </div>
  )
}
