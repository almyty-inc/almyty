/* Shared formatting helpers for the analytics tabs. */

import { formatDate as calendarDate } from '@/lib/utils'

/** Durations read the same here as everywhere else: "0.4s", "55s", "1m 18s". */
export { formatDuration as formatMs } from '@/lib/format'

export function formatDate(date: string | null): string {
  if (!date) return 'Never'
  const d = new Date(date)
  const now = new Date()
  const diff = now.getTime() - d.getTime()
  if (diff < 60000) return 'Just now'
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`
  return calendarDate(d)
}

export function formatNumber(n: number): string {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return n.toString()
}

/**
 * Data-driven y-axis ceiling for the analytics charts: the smallest
 * "nice" number (1, 2 or 5 times a power of ten) at or above the max
 * data value, with a small floor so a near-empty chart still gets a
 * readable scale instead of a collapsed axis. No fixed maximum — a
 * week of low volume must not render against a 200-high axis.
 */
export function computeYAxisMax(values: number[], minCeiling = 10): number {
  const max = Math.max(0, ...values.filter((v) => Number.isFinite(v)))
  if (max <= minCeiling) return minCeiling
  const magnitude = Math.pow(10, Math.floor(Math.log10(max)))
  for (const step of [1, 2, 5]) {
    if (max <= step * magnitude) return step * magnitude
  }
  return 10 * magnitude
}

/**
 * A caller's IP address with its host part hidden: "95.91.x.x" for IPv4,
 * the first two groups and "…" for IPv6. The request log shows this by
 * default; only an admin sees the whole address, on hover.
 */
export function maskIp(ip: string | null | undefined): string {
  const raw = String(ip ?? '').trim()
  if (!raw) return ''
  // An IPv4 address mapped into IPv6 (::ffff:95.91.12.34) reads as the IPv4 one.
  const v4 = /(?:^|:)(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(raw)
  if (v4) return `${v4[1]}.${v4[2]}.x.x`
  if (raw.includes(':')) {
    const groups = raw.split(':').filter(Boolean)
    return `${groups.slice(0, 2).join(':')}:…`
  }
  return 'hidden'
}
