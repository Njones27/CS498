import type { LotSummary } from '../api/schemas'

export type FullnessLevel = 'plenty' | 'filling' | 'nearly-full' | 'no-data'

export interface Fullness {
  level: FullnessLevel
  label: string
}

export type BarSegmentKind = 'occupied' | 'closed' | 'unknown' | 'free'

export interface BarSegment {
  kind: BarSegmentKind
  label: string
  count: number
  percent: number
}

export const BAR_LEGEND: ReadonlyArray<{ kind: BarSegmentKind; label: string }> = [
  { kind: 'occupied', label: 'Full' },
  { kind: 'closed', label: 'Closed' },
  { kind: 'unknown', label: 'Unknown' },
  { kind: 'free', label: 'Empty' },
]

/**
 * Breakdown of a lot's active spaces ordered left-to-right:
 * full (red) -> closed (yellow) -> unknown (gray) -> empty (green).
 * Falls back to 100% unknown when all counts are zero.
 */
export function lotSegments(summary: LotSummary): BarSegment[] {
  const counts: Record<BarSegmentKind, number> = {
    occupied: Math.max(0, summary.occupied),
    closed: Math.max(0, summary.closed),
    unknown: Math.max(0, summary.unknown),
    free: Math.max(0, summary.free),
  }
  const total = counts.occupied + counts.closed + counts.unknown + counts.free
  if (total <= 0) {
    return [{ kind: 'unknown', label: 'Unknown', count: 0, percent: 100 }]
  }
  return BAR_LEGEND.flatMap(({ kind, label }) => {
    const count = counts[kind]
    if (count <= 0) return []
    return [{ kind, label, count, percent: (count / total) * 100 }]
  })
}

/** US-15 thresholds: Plenty >= 30%, Filling up 10-29%, Nearly full < 10%. */
export function fullnessFor(openPercent: number | null): Fullness {
  if (openPercent === null) return { level: 'no-data', label: 'no recent data' }
  if (openPercent >= 30) return { level: 'plenty', label: 'Plenty' }
  if (openPercent >= 10) return { level: 'filling', label: 'Filling up' }
  return { level: 'nearly-full', label: 'Nearly full' }
}

/**
 * The whole-number open percent to both classify and display, or null without recent data.
 * The API already sends an integer; rounding here keeps the label and the level in step regardless.
 */
export function displayOpenPercent(summary: LotSummary): number | null {
  return summary.hasRecentData && summary.openPercent !== null ? Math.round(summary.openPercent) : null
}

/**
 * The whole-number open percent from the lot's last readings when none are recent, or null when
 * there is recent data (use displayOpenPercent) or the lot has never been observed.
 * Drone photos are often uploaded hours after they were taken, so their readings arrive old.
 */
export function lastReadingPercent(summary: LotSummary): number | null {
  if (summary.hasRecentData || !summary.lastObservedAt || summary.total <= 0) return null
  return Math.round((summary.free / summary.total) * 100)
}
