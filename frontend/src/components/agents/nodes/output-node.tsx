import React from 'react'
import { Handle, Position, type NodeProps } from '@xyflow/react'
import { LogOut } from 'lucide-react'

import { pluralized } from '@/lib/utils'

const MAX = 40

function cut(text: string): string {
  return text.length > MAX ? `${text.substring(0, MAX)}...` : text
}

/**
 * The output mapping in words: a template as written, a structured
 * mapping by its field names. A mapping object used to print as
 * "[object Object]" (Second Look 2 Challengers).
 */
export function describeOutputMapping(mapping: unknown): string {
  if (mapping === undefined || mapping === null || mapping === '') return 'No mapping'
  if (typeof mapping === 'string') return cut(mapping)
  if (Array.isArray(mapping)) return cut(pluralized(mapping.length, 'item'))
  if (typeof mapping === 'object') {
    const fields = Object.keys(mapping as Record<string, unknown>)
    if (fields.length === 0) return 'No mapping'
    return cut(`Fields: ${fields.join(', ')}`)
  }
  return cut(String(mapping))
}

export function OutputNode({ data, selected }: NodeProps) {
  return (
    <div className={`rounded-xl border-2 bg-card shadow-sm w-[220px] hover:shadow-md transition-shadow ${selected ? 'border-primary ring-2 ring-primary' : 'border-border'}`}>
      <Handle type="target" position={Position.Left} className="!w-3 !h-3 !bg-red-500 !border-red-600" />
      <div className="px-3 py-2 bg-gradient-to-r from-red-50 to-red-100 dark:from-red-950 dark:to-red-900 rounded-t-[10px] border-b flex items-center gap-2">
        <LogOut className="h-3.5 w-3.5 text-red-700 dark:text-red-300" />
        <span className="text-xs font-semibold text-red-700 dark:text-red-300">Output</span>
      </div>
      <div className="p-3">
        <div className="text-sm font-medium truncate">What the run returns</div>
        <div className="text-xs text-muted-foreground truncate mt-0.5" data-testid="output-node-mapping">
          {describeOutputMapping(data.mapping)}
        </div>
      </div>
    </div>
  )
}