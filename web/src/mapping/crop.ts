import type { DraftLayout, Point } from './types'
import type { components } from '../api/types.gen'

/**
 * The part of a viewpoint's reference photo that shows the lot, as fractions of the photo. Find stalls
 * looks only inside it, so roofs, roads and fields around the lot add no false stalls and the search is
 * faster. A crop belongs to one viewpoint (it frames that camera position); with `keepCrop` ("save crop
 * for future uploads?") it carries over to every new reference photo of that viewpoint.
 */
export type Crop = components['schemas']['Crop']

/** Smallest crop side, as a share of the photo: a smaller box is a slip of the mouse, not a crop. */
export const MIN_CROP = 0.05

/** The crop two opposite corners span, clamped to the photo, or null when it is too small. */
export function cropFromBox(a: Point, b: Point): Crop | null {
  const clamp = (v: number) => Math.min(1, Math.max(0, v))
  const x0 = clamp(Math.min(a[0], b[0]))
  const x1 = clamp(Math.max(a[0], b[0]))
  const y0 = clamp(Math.min(a[1], b[1]))
  const y1 = clamp(Math.max(a[1], b[1]))
  if (x1 - x0 < MIN_CROP || y1 - y0 < MIN_CROP) return null
  const r = (v: number) => Number(v.toFixed(4))
  return { x: r(x0), y: r(y0), w: r(x1 - x0), h: r(y1 - y0) }
}

/** An SVG path covering the photo outside the crop (fill-rule evenodd), to dim what Find stalls skips. */
export function outsideCropPath(crop: Crop, width: number, height: number): string {
  const x0 = crop.x * width
  const y0 = crop.y * height
  const x1 = (crop.x + crop.w) * width
  const y1 = (crop.y + crop.h) * height
  return `M0,0H${width}V${height}H0Z M${x0},${y0}V${y1}H${x1}V${y0}Z`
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
