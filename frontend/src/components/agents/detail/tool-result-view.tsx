/**
 * Two tool answers the run view showed as raw data, read for a person:
 *
 * - Tool discovery (search_tools / get_tool, the meta-tools an agent in
 *   discover mode uses): the matches as a list of tool names and what each
 *   does, and one tool's details, not the JSON the model received.
 * - A file an API returned base64-encoded (GitHub's contents API:
 *   `{ name, path, size, encoding: "base64", content }`): a text file's
 *   decoded text in a code block, folded until "Show all"; a binary file
 *   by its name and size only.
 *
 * Display only: the step's recorded output, and what the model was given,
 * stay as they were ("Raw data" still shows them). Hooked into
 * step-body.tsx's tool call branch.
 */
import { Badge } from '@/components/ui/badge'
import { pluralized } from '@/lib/utils'
import { ExpandableText } from './step-body'

type ToolStep = { input?: unknown; output?: unknown }

function obj(v: unknown): Record<string, any> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null
}

/** An object output, from the object or its JSON text. */
function parsed(output: unknown): Record<string, any> | null {
  if (typeof output === 'string') {
    const t = output.trim()
    if (!t.startsWith('{')) return null
    try {
      return obj(JSON.parse(t))
    } catch {
      return null
    }
  }
  return obj(output)
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

/** The name of the tool a step called. */
function calledTool(step: ToolStep): string {
  const tool = obj(step.input)?.tool
  return typeof tool === 'string' ? tool : ''
}

export interface ToolSearchHit {
  name: string
  title?: string
  summary?: string
  sideEffect?: string
}

/** search_tools' matches, or null when the step is not a tool search or has none to show. */
export function toolSearchHitsOf(step: ToolStep): { hits: ToolSearchHit[]; total: number | null } | null {
  if (calledTool(step) !== 'search_tools') return null
  const out = parsed(step.output)
  if (!out || !Array.isArray(out.tools)) return null
  const hits = out.tools
    .map((t: unknown) => obj(t))
    .filter((t): t is Record<string, any> => !!t && typeof t.name === 'string' && !!t.name)
    .map((t) => ({ name: t.name as string, title: str(t.title), summary: str(t.summary), sideEffect: str(t.sideEffect) }))
  return { hits, total: typeof out.total === 'number' ? out.total : null }
}

export interface ToolDetail {
  name: string
  title?: string
  description?: string
  sideEffect?: string
  args: Array<{ name: string; required: boolean; description?: string }>
}

/** get_tool's answer: one tool's name, what it does and the arguments it takes; null for any other step. */
export function toolDetailOf(step: ToolStep): ToolDetail | null {
  if (calledTool(step) !== 'get_tool') return null
  const out = parsed(step.output)
  if (!out || typeof out.name !== 'string' || !out.name) return null
  const schema = obj(out.inputSchema)
  const required = new Set<string>(Array.isArray(schema?.required) ? schema!.required : [])
  const args = Object.entries(obj(schema?.properties) ?? {}).map(([name, p]) => ({
    name,
    required: required.has(name),
    description: str(obj(p)?.description),
  }))
  return { name: out.name, title: str(out.title), description: str(out.description), sideEffect: str(out.sideEffect), args }
}

export interface Base64File {
  name?: string
  path?: string
  size: number
  /** The decoded text, or null for a binary file. */
  text: string | null
}

/** The base64 file an API returned (GitHub's contents shape), on the output or under its `data`; null otherwise. */
export function base64FileOf(output: unknown): Base64File | null {
  const top = parsed(output)
  const o = top && top.encoding === 'base64' && typeof top.content === 'string' ? top : parsed(top?.data)
  if (!o || o.encoding !== 'base64' || typeof o.content !== 'string') return null
  let bytes: Uint8Array
  try {
    const raw = atob(o.content.replace(/\s+/g, ''))
    bytes = Uint8Array.from(raw, (c) => c.charCodeAt(0))
  } catch {
    return null
  }
  let text: string | null = null
  if (!bytes.includes(0)) {
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      text = null
    }
  }
  return {
    name: str(o.name),
    path: str(o.path),
    size: typeof o.size === 'number' ? o.size : bytes.length,
    text,
  }
}

/** "812 B", "4.2 KB", "1.3 MB". */
export function byteSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/** At most this much decoded text goes into the page; the rest is in "Raw data". */
const MAX_SHOWN_CHARS = 20_000

const SIDE_EFFECT_LABEL: Record<string, string> = { read: 'reads', write: 'writes', destructive: 'destructive' }

function SideEffect({ value }: { value?: string }) {
  if (!value || !SIDE_EFFECT_LABEL[value]) return null
  return (
    <Badge variant={value === 'destructive' ? 'destructive' : value === 'write' ? 'warning' : 'neutral'} className="text-[10px]">
      {SIDE_EFFECT_LABEL[value]}
    </Badge>
  )
}

/** Whether ToolResultView has a readable form of this step's output. */
export function hasToolResultView(step: ToolStep): boolean {
  return !!(toolSearchHitsOf(step) || toolDetailOf(step) || base64FileOf(step.output))
}

/** A tool search, a tool's details or a base64 file, in readable form; null for any other output. */
export function ToolResultView({ step, testId }: { step: ToolStep; testId?: string }) {
  const search = toolSearchHitsOf(step)
  if (search) {
    return (
      <div className="space-y-1" data-testid={testId ? `${testId}-search` : undefined}>
        <div className="text-xs text-muted-foreground">
          {search.hits.length === 0
            ? 'No matching tools'
            : `Found ${pluralized(search.hits.length, 'tool')}${search.total && search.total > search.hits.length ? ` of ${search.total}` : ''}`}
        </div>
        {search.hits.length > 0 && (
          <ul className="space-y-1 text-xs">
            {search.hits.map((hit) => (
              <li key={hit.name} className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium">{hit.title ?? hit.name}</span>
                  {hit.title && <span className="font-mono text-muted-foreground">{hit.name}</span>}
                  <SideEffect value={hit.sideEffect} />
                </div>
                {hit.summary && <div className="text-muted-foreground [overflow-wrap:anywhere]">{hit.summary}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>
    )
  }

  const detail = toolDetailOf(step)
  if (detail) {
    return (
      <div className="space-y-1 text-xs" data-testid={testId ? `${testId}-tool-detail` : undefined}>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-medium">{detail.title ?? detail.name}</span>
          {detail.title && <span className="font-mono text-muted-foreground">{detail.name}</span>}
          <SideEffect value={detail.sideEffect} />
        </div>
        {detail.description && <ExpandableText text={detail.description} />}
        {detail.args.length > 0 && (
          <div>
            <span className="text-muted-foreground">Takes </span>
            {detail.args.map((a, i) => (
              <span key={a.name}>
                {i > 0 && ', '}
                <span className="font-mono">{a.name}</span>
                {a.required && <span className="text-muted-foreground"> (required)</span>}
              </span>
            ))}
          </div>
        )}
      </div>
    )
  }

  const file = base64FileOf(step.output)
  if (file) {
    const label = file.path ?? file.name ?? 'File'
    const text = file.text !== null && file.text.length > MAX_SHOWN_CHARS ? `${file.text.slice(0, MAX_SHOWN_CHARS)}\n…` : file.text
    return (
      <div className="space-y-1" data-testid={testId ? `${testId}-file` : undefined}>
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <span className="font-mono font-medium [overflow-wrap:anywhere]">{label}</span>
          <span className="text-muted-foreground">{byteSize(file.size)}</span>
          {text === null && <Badge variant="neutral" className="text-[10px]">binary file, not shown</Badge>}
        </div>
        {text !== null && (text.trim() ? <ExpandableText text={text} code testId={testId ? `${testId}-file-text` : undefined} /> : <div className="text-xs text-muted-foreground">Empty file.</div>)}
      </div>
    )
  }
  return null
}
