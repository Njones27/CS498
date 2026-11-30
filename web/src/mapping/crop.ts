import type { DraftLayout, Point } from './types'
import type { components } from '../api/types.gen'

/**
 * The part of a viewpoint's reference photo that shows the lot, as fractions of the photo. Find stalls
 * looks only inside it, so roofs, roads and fields around the lot add no false stalls and the search is
 * faster. A crop belongs to one viewpoint (it frames that camera position); with `keepCrop` ("save crop
 * for future uploads?") it carries over to every new reference photo of that viewpoint.
 */
export type Crop = components['schemas']['Crop']

/** How the crop is drawn: a box dragged out and resized, or a shape clicked corner by corner. */
export type CropShape = 'rectangle' | 'custom'

/** Most corners a custom crop may have (the API's limit). */
export const MAX_CROP_POINTS = 100

/** Smallest crop side, as a share of the photo: a smaller box is a slip of the mouse, not a crop. */
export const MIN_CROP = 0.05

const r4 = (v: number) => Number(v.toFixed(4))
const clamp01 = (v: number) => Math.min(1, Math.max(0, v))

/** The crop two opposite corners span, clamped to the photo, or null when it is too small. */
export function cropFromBox(a: Point, b: Point): Crop | null {
  const x0 = clamp01(Math.min(a[0], b[0]))
  const x1 = clamp01(Math.max(a[0], b[0]))
  const y0 = clamp01(Math.min(a[1], b[1]))
  const y1 = clamp01(Math.max(a[1], b[1]))
  if (x1 - x0 < MIN_CROP || y1 - y0 < MIN_CROP) return null
  return { x: r4(x0), y: r4(y0), w: r4(x1 - x0), h: r4(y1 - y0) }
}

function segmentsCross(a: Point, b: Point, c: Point, d: Point): boolean {
  const side = (p: Point, q: Point, r: Point) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
  const d1 = side(c, d, a)
  const d2 = side(c, d, b)
  const d3 = side(a, b, c)
  const d4 = side(a, b, d)
  return d1 * d2 < 0 && d3 * d4 < 0
}

/** Whether two sides of the closed shape cross (a bow tie): such a shape has no clear inside. */
export function crossesItself(points: Point[]): boolean {
  const n = points.length
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue // neighbours through the closing side
      if (segmentsCross(points[i], points[(i + 1) % n], points[j], points[(j + 1) % n])) return true
    }
  }
  return false
}

/**
 * A custom crop from the corners clicked round the lot, clamped to the photo, with its bounding box as
 * the box (the server searches the box and blanks out what lies outside the shape). Null when there are
 * fewer than 3 corners, the shape crosses itself, or it is too small to be a crop.
 */
export function cropFromPolygon(points: Point[]): Crop | null {
  if (points.length < 3 || points.length > MAX_CROP_POINTS) return null
  const pts = points.map(([x, y]) => [r4(clamp01(x)), r4(clamp01(y))] as Point)
  if (crossesItself(pts)) return null
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  const x0 = Math.min(...xs)
  const y0 = Math.min(...ys)
  const x1 = Math.max(...xs)
  const y1 = Math.max(...ys)
  if (x1 - x0 < MIN_CROP || y1 - y0 < MIN_CROP) return null
  return { x: x0, y: y0, w: r4(x1 - x0), h: r4(y1 - y0), polygon: pts }
}

/** The crop's outline as photo fractions: the drawn shape, or the box's four corners clockwise. */
export function cropCorners(crop: Crop): Point[] {
  if (crop.polygon && crop.polygon.length >= 3) return crop.polygon.map(([x, y]) => [x, y] as Point)
  const x1 = crop.x + crop.w
  const y1 = crop.y + crop.h
  return [
    [crop.x, crop.y],
    [x1, crop.y],
    [x1, y1],
    [crop.x, y1],
  ]
}

/** A rectangle side or corner handle: which edges of the box it moves. */
export type CropHandle = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

/**
 * The box with the edges a handle holds moved to `to`, keeping the rest. Dragged past the opposite edge,
 * it flips over; it keeps the old box rather than shrink below MIN_CROP.
 */
export function resizeCrop(crop: Crop, handle: CropHandle, to: Point): Crop {
  let x0 = crop.x
  let y0 = crop.y
  let x1 = crop.x + crop.w
  let y1 = crop.y + crop.h
  if (handle.includes('w')) x0 = to[0]
  if (handle.includes('e')) x1 = to[0]
  if (handle.includes('n')) y0 = to[1]
  if (handle.includes('s')) y1 = to[1]
  return cropFromBox([x0, y0], [x1, y1]) ?? crop
}

/** The crop moved by `d`, kept inside the photo. */
export function moveCrop(crop: Crop, d: Point): Crop {
  const dx = Math.min(1 - crop.x - crop.w, Math.max(-crop.x, d[0]))
  const dy = Math.min(1 - crop.y - crop.h, Math.max(-crop.y, d[1]))
  if (crop.polygon) {
    return cropFromPolygon(crop.polygon.map(([x, y]) => [x + dx, y + dy] as Point)) ?? crop
  }
  return { ...crop, x: r4(crop.x + dx), y: r4(crop.y + dy) }
}

/** A custom crop with one corner moved; the old crop when that would cross the shape over itself. */
export function moveCropCorner(crop: Crop, idx: number, to: Point): Crop {
  if (!crop.polygon) return crop
  const pts = crop.polygon.map(([x, y], i) => (i === idx ? [to[0], to[1]] : [x, y]) as Point)
  return cropFromPolygon(pts) ?? crop
}

/** The crop's own outline as an SVG path, in photo px. */
export function cropPath(crop: Crop, width: number, height: number): string {
  if (crop.polygon && crop.polygon.length >= 3) {
    return `M${crop.polygon.map(([x, y]) => `${r4(x * width)},${r4(y * height)}`).join('L')}Z`
  }
  const x0 = crop.x * width
  const y0 = crop.y * height
  const x1 = (crop.x + crop.w) * width
  const y1 = (crop.y + crop.h) * height
  return `M${x0},${y0}V${y1}H${x1}V${y0}Z`
}

/** An SVG path covering the photo outside the crop (fill-rule evenodd), to dim what Find stalls skips. */
export function outsideCropPath(crop: Crop, width: number, height: number): string {
  return `M0,0H${width}V${height}H0Z ${cropPath(crop, width, height)}`
}

/** Set (or clear, with null) a viewpoint's crop and whether it carries over to future photos. */
export function withCrop(draft: DraftLayout, viewId: string, crop: Crop | null, keepCrop: boolean): DraftLayout {
  return {
    ...draft,
    viewpoints: draft.viewpoints.map((v) =>
      v.viewId === viewId ? { ...v, crop, keepCrop: crop !== null && keepCrop } : v,
    ),
  }
}

/**
 * After a new reference photo: the server kept the viewpoint's crop only if it was saved for future
 * uploads, so drop an unsaved one here too, or the next save would put it back.
 */
export function forgetUnsavedCrop(draft: DraftLayout, viewId: string): DraftLayout {
  return {
    ...draft,
    viewpoints: draft.viewpoints.map((v) => (v.viewId === viewId && !v.keepCrop && v.crop ? { ...v, crop: null } : v)),
  }
}
