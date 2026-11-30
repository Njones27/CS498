import type { DraftLayout, DraftSpace, Point } from '../types'
import { cellAt, cellLabel, cellRect, cellTaken, labelDigits, rowLetter, type Cell, type Grid } from './grid'
import { normalizeLabel, parseLabel } from './labels'

// Moving several schematic spaces at once, and numbering each section of rows from 1. Both change the
// schematic only: the spaces' outlines on the photos stay where they are, so a group can be lined up
// with the photo by hand (a top row the straightening numbered 2 goes up to 1). Pure.

const r2 = (v: number) => Math.round(v * 100) / 100
const center = (s: DraftSpace): Point => [s.rect.x + s.rect.w / 2, s.rect.y + s.rect.h / 2]
/** A row-number label (C-07) or none: those are named for their cell; a name like "Gate" is kept. */
const renamable = (label: string) => !label.trim() || parseLabel(label) !== null

export interface GroupMove {
  draft: DraftLayout
  /** Active spaces that moved. */
  moved: number
  /** Of those, how many took a new label. */
  renamed: number
}

/** The label a moved space takes in `cell`, or its own when it isn't a row-number label or the cell has none. */
function labelFor(space: DraftSpace, cell: Cell, digits: number): string {
  if (!renamable(space.label)) return space.label
  return cellLabel(cell, Math.max(2, parseLabel(space.label)?.digits ?? digits)) ?? space.label
}

/**
 * Every active space in `ids` moves `dRow` rows and `dCol` columns on the grid, into the box of its new
 * cell, and is named for that cell. The rest of the lot stays. A message instead when a space would
 * leave the lettered rows or go left of column 1, or land in a cell (or take a label) a space outside
 * the group has.
 */
export function moveGroupByCells(draft: DraftLayout, g: Grid, ids: ReadonlySet<string>, dRow: number, dCol: number): GroupMove | string {
  const group = draft.spaces.filter((s) => ids.has(s.spaceId) && !s.retired)
  if (group.length === 0 || (dRow === 0 && dCol === 0)) return { draft, moved: 0, renamed: 0 }
  const others = draft.spaces.filter((s) => !ids.has(s.spaceId))
  const digits = labelDigits(draft.spaces)
  const next = new Map<string, DraftSpace>()
  for (const s of group) {
    const from = cellAt(g, center(s))
    const to = { row: from.row + dRow, col: from.col + dCol }
    if (to.row < 0 || to.col < 0) {
      return to.row < 0 ? 'That would move spaces above row A; nothing moved' : 'That would move spaces left of column 1; nothing moved'
    }
    const label = labelFor(s, to, digits)
    if (cellTaken(g, others, to, renamable(s.label) ? label : null)) {
      const there = others.find((o) => {
        if (o.retired) return false
        const c = cellAt(g, center(o))
        return c.row === to.row && c.col === to.col
      })
      const name = there?.label.trim() || (renamable(s.label) ? label : 'a space')
      return `${name} is in the way (it stays put); nothing moved`
    }
    next.set(s.spaceId, { ...s, rect: cellRect(g, to), label })
  }
  return applyMoves(draft, next)
}

/**
 * Every active space in `ids` moves by (`dx`, `dy`) schematic units, as it is. With a `grid`, a space
 * whose middle lands in another cell is named for that cell (a name like "Gate" is kept); a message
 * instead when that label belongs to a space outside the group.
 */
export function moveGroupBy(draft: DraftLayout, g: Grid | null, ids: ReadonlySet<string>, dx: number, dy: number): GroupMove | string {
  const group = draft.spaces.filter((s) => ids.has(s.spaceId) && !s.retired)
  if (group.length === 0 || (dx === 0 && dy === 0)) return { draft, moved: 0, renamed: 0 }
  const otherLabels = new Set(
    draft.spaces.filter((s) => !ids.has(s.spaceId) && !s.retired && s.label.trim()).map((s) => normalizeLabel(s.label)),
  )
  const digits = labelDigits(draft.spaces)
  const next = new Map<string, DraftSpace>()
  for (const s of group) {
    const rect = { ...s.rect, x: r2(s.rect.x + dx), y: r2(s.rect.y + dy) }
    let label = s.label
    if (g) {
      const from = cellAt(g, center(s))
      const to = cellAt(g, [rect.x + rect.w / 2, rect.y + rect.h / 2])
      if ((from.row !== to.row || from.col !== to.col) && to.row >= 0 && to.col >= 0) label = labelFor(s, to, digits)
      if (label !== s.label && otherLabels.has(normalizeLabel(label))) return `${label} is already taken by a space outside the selection; nothing moved`
    }
    next.set(s.spaceId, { ...s, rect, label })
  }
  return applyMoves(draft, next)
}

function applyMoves(draft: DraftLayout, next: Map<string, DraftSpace>): GroupMove {
  let renamed = 0
  const spaces = draft.spaces.map((s) => {
    const n = next.get(s.spaceId)
    if (!n) return s
    if (n.label !== s.label) renamed++
    return n
  })
  return { draft: { ...draft, spaces }, moved: next.size, renamed }
}

/** One section of rows (back to back, no drive between them) that `numberRowsFromOne` moved. */
export interface SectionShift {
  /** The rows' letters, top to bottom, like "E-F". */
  rows: string
  /** Columns it moved: negative is towards column 1. */
  by: number
}

/**
 * Number rows from 1: in each section of rows (rows back to back, split where the grid has a drive
 * aisle or an empty row), the first space of the section goes into column 1 and the rest of the section
 * moves with it, renamed for their cells. So a section a slanted photo left starting at 02 or 03 starts
 * at 01, and rows back to back keep lining up. Only the schematic changes; photo outlines stay put.
 */
export function numberRowsFromOne(draft: DraftLayout, g: Grid): GroupMove & { sections: SectionShift[] } {
  const active = draft.spaces.filter((s) => !s.retired).map((s) => ({ s, cell: cellAt(g, center(s)) }))
  const rows = [...new Set(active.map((a) => a.cell.row))].filter((r) => r >= 0).sort((a, b) => a - b)
  const aisleBefore = new Set((g.aisles ?? []).map((a) => a.row))
  const sections: number[][] = []
  for (const r of rows) {
    const last = sections[sections.length - 1]
    const prev = last?.[last.length - 1]
    if (last && prev === r - 1 && !aisleBefore.has(r)) last.push(r)
    else sections.push([r])
  }
  const digits = labelDigits(draft.spaces)
  const next = new Map<string, DraftSpace>()
  const shifts: SectionShift[] = []
  for (const section of sections) {
    const inSection = active.filter((a) => section.includes(a.cell.row))
    const first = Math.min(...inSection.map((a) => a.cell.col))
    if (first === 0) continue
    for (const { s, cell } of inSection) {
      const to = { row: cell.row, col: cell.col - first }
      next.set(s.spaceId, { ...s, rect: cellRect(g, to), label: labelFor(s, to, digits) })
    }
    const letters = section.map((r) => rowLetter(r)).filter(Boolean)
    shifts.push({ rows: letters.length > 1 ? `${letters[0]}-${letters[letters.length - 1]}` : (letters[0] ?? ''), by: -first })
  }
  return { ...applyMoves(draft, next), sections: shifts }
}
