import { describe, expect, it } from 'vitest'
import { space } from '../fixtures/david'
import type { DraftLayout, DraftSpace } from '../types'
import { moveGroupBy, moveGroupByCells, numberRowsFromOne } from './group'
import { cellRect, fitGrid, type Grid } from './grid'

/** Box 50 x 100 in a 60 x 110 cell; a drive (aisle) of 100 before row C. */
const GRID: Grid = { x0: 0, y0: 0, cellW: 60, cellH: 110, boxW: 50, boxH: 100, aisles: [{ row: 2, gap: 100 }] }

/** One space per [row, col], labeled for that cell. */
function lot(cells: [number, number][], over: Partial<DraftSpace> = {}): DraftLayout {
  const spaces = cells.map(([row, col]) => {
    const label = `${String.fromCharCode(65 + row)}-${String(col + 1).padStart(2, '0')}`
    return space(label, 0, 0, { rect: cellRect(GRID, { row, col }), ...over })
  })
  return {
    lotId: 'lot',
    revision: 1,
    basedOnVersion: null,
    updatedAt: '2026-11-29T00:00:00Z',
    updatedBy: null,
    schematic: { width: 1000, height: 600 },
    spaces,
    viewpoints: [{ viewId: 'V1', name: 'V1', referenceImage: null, outlines: { 'C-02': [[0.1, 0.1], [0.2, 0.1], [0.2, 0.2], [0.1, 0.2]] }, outlineReview: {} }],
  }
}

const labels = (d: DraftLayout) => Object.fromEntries(d.spaces.map((s) => [s.spaceId, s.label]))

describe('moveGroupByCells', () => {
  it('moves a whole row one cell towards column 1, renamed for its cells; the photo outlines stay', () => {
    const d = lot([[0, 0], [0, 1], [2, 1], [2, 2], [2, 3]])
    const res = moveGroupByCells(d, GRID, new Set(['C-02', 'C-03', 'C-04']), 0, -1)
    if (typeof res === 'string') throw new Error(res)
    expect(res.moved).toBe(3)
    expect(res.renamed).toBe(3)
    expect(labels(res.draft)).toEqual({ 'A-01': 'A-01', 'A-02': 'A-02', 'C-02': 'C-01', 'C-03': 'C-02', 'C-04': 'C-03' })
    expect(res.draft.spaces.find((s) => s.spaceId === 'C-02')!.rect).toEqual(cellRect(GRID, { row: 2, col: 0 }))
    expect(res.draft.viewpoints).toBe(d.viewpoints)
  })

  it('refuses a move into a space outside the group, or past row A and column 1', () => {
    const d = lot([[0, 0], [0, 1], [0, 2]])
    expect(moveGroupByCells(d, GRID, new Set(['A-02', 'A-03']), 0, -1)).toMatch(/A-01 is in the way/)
    expect(moveGroupByCells(d, GRID, new Set(['A-01']), 0, -1)).toMatch(/left of column 1/)
    expect(moveGroupByCells(d, GRID, new Set(['A-01']), -1, 0)).toMatch(/above row A/)
  })

  it('keeps a name like "Gate" and moves retired spaces not at all', () => {
    const d = lot([[0, 1]])
    d.spaces.push(space('gate', 0, 0, { label: 'Gate', rect: cellRect(GRID, { row: 0, col: 2 }) }))
    d.spaces.push(space('old', 0, 0, { label: 'A-05', retired: true, rect: cellRect(GRID, { row: 0, col: 4 }) }))
    const res = moveGroupByCells(d, GRID, new Set(['A-02', 'gate', 'old']), 0, -1)
    if (typeof res === 'string') throw new Error(res)
    expect(labels(res.draft)).toMatchObject({ 'A-02': 'A-01', gate: 'Gate', old: 'A-05' })
    expect(res.draft.spaces.find((s) => s.spaceId === 'old')!.rect).toEqual(cellRect(GRID, { row: 0, col: 4 }))
  })
})

describe('moveGroupBy', () => {
  it('moves by units, renaming a space whose middle lands in another cell', () => {
    const d = lot([[0, 1], [0, 2]])
    const res = moveGroupBy(d, GRID, new Set(['A-02', 'A-03']), -60, 0)
    if (typeof res === 'string') throw new Error(res)
    expect(labels(res.draft)).toEqual({ 'A-02': 'A-01', 'A-03': 'A-02' })
    expect(res.draft.spaces[0].rect.x).toBe(cellRect(GRID, { row: 0, col: 1 }).x - 60)
  })

  it('keeps labels without a grid, and refuses one a space outside the group has', () => {
    const d = lot([[0, 0], [0, 2]])
    const free = moveGroupBy(d, null, new Set(['A-03']), -60, 0)
    if (typeof free === 'string') throw new Error(free)
    expect(labels(free.draft)['A-03']).toBe('A-03')
    expect(moveGroupBy(d, GRID, new Set(['A-03']), -120, 0)).toMatch(/A-01 is already taken/)
  })
})

describe('numberRowsFromOne', () => {
  it('starts each section of rows at 01, keeping rows back to back lined up', () => {
    // Section A-B starts at column 2 (B a column later); section C, after the drive, at column 3.
    const d = lot([[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 2], [2, 3]])
    const res = numberRowsFromOne(d, GRID)
    expect(labels(res.draft)).toEqual({
      'A-02': 'A-01', 'A-03': 'A-02', 'A-04': 'A-03', 'B-03': 'B-02', 'B-04': 'B-03', 'C-03': 'C-01', 'C-04': 'C-02',
    })
    expect(res.sections).toEqual([{ rows: 'A-B', by: -1 }, { rows: 'C', by: -2 }])
    expect(res.draft.viewpoints).toBe(d.viewpoints)
    // The grid the new labels describe still has its aisle before C.
    expect(fitGrid(res.draft.spaces).aisles).toHaveLength(1)
  })

  it('leaves a lot that already starts at 01 as it is', () => {
    const d = lot([[0, 0], [0, 1], [2, 0]])
    const res = numberRowsFromOne(d, GRID)
    expect(res.moved).toBe(0)
    expect(res.draft.spaces).toEqual(d.spaces)
  })
})
