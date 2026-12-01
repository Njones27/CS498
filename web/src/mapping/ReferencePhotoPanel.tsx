import { useEffect, useId, useRef, useState } from 'react'
import { api, errorMessage } from '../api/client'
import { putFile } from '../lib/putFile'
import { MAX_UPLOAD_BYTES, TOO_LARGE_MESSAGE } from '../lib/uploadValidation'
import { sha256Hex } from '../lib/sha256'
import {
  getSvgPoint,
  isValidQuad,
  orderClockwise,
  polygonCenter,
  polygonToSvgPoints,
} from './photo/geom'
import {
  cropCorners,
  cropFromBox,
  cropFromPolygon,
  cropPath,
  MAX_CROP_POINTS,
  moveCrop,
  moveCropCorner,
  outsideCropPath,
  resizeCrop,
  withCrop,
  type Crop,
  type CropHandle,
  type CropShape,
} from './crop'
import { placeFromPhoto } from './photoGrid'
import { ProposalReview } from './ProposalReview'
import {
  acceptProposals,
  addLeftOutCars,
  forgetRejected,
  mergeProposals,
  mergeWideStalls,
  rejectProposals,
  type ProposedStall,
  type WideStall,
} from './proposals'
import { straightenFoundCars } from './straighten'
import { canDeleteSpace, removeSpaces } from './schematic/edits'
import { fitGrid } from './schematic/grid'
import { useStallFinder } from './useStallFinder'
import { addSpaceFromOutline, followOutline, setSynced, suggestOutline } from './sync'
import type {
  DraftLayout,
  DraftViewpoint,
  Outline,
  Point,
  ReferenceCompleteResponse,
  ReferencePhotoPanelProps,
  ReferenceUploadSlot,
} from './types'

/** Pointer travel (screen px) before a press on the photo becomes a box drag rather than a corner click. */
const BOX_THRESHOLD_PX = 4
/** How soon after a box drag's release a click on the photo is taken to be that release's click. */
const BOX_CLICK_WINDOW_MS = 300
/** A click this close (screen px) to a custom crop's first corner closes the shape. */
const CLOSE_CROP_PX = 14
/** The rectangle crop's resize handles: corners, then the middles of its sides. */
const CROP_HANDLES: CropHandle[] = ['nw', 'ne', 'se', 'sw', 'n', 'e', 's', 'w']
/** Smallest box side, as a fraction of the photo, that counts as a space. */
const MIN_BOX = 0.004

/** The four corners, clockwise from top-left, of the box spanned by two photo points. */
function boxOutline(a: Point, b: Point): Outline | null {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])]
  const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])]
  if (x1 - x0 < MIN_BOX || y1 - y0 < MIN_BOX) return null
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ]
}

/** Keep a move of all `pts` by `d` on the photo: the move is cut short at the edge, so the shape holds. */
function clampMove(pts: Point[], d: Point): Point {
  const xs = pts.map((p) => p[0])
  const ys = pts.map((p) => p[1])
  return [
    Math.min(Math.max(d[0], -Math.min(...xs)), 1 - Math.max(...xs)),
    Math.min(Math.max(d[1], -Math.min(...ys)), 1 - Math.max(...ys)),
  ]
}

const round4 = (v: number) => Number(v.toFixed(4))
const NO_IDS: ReadonlySet<string> = new Set()

/**
 * The outline while a drag is at photo point `p`: a corner goes to `p`; a side moves straight out or in
 * (along its normal, measured in photo pixels so a non-square photo doesn't skew it); the body moves by
 * the drag. Corners that don't move keep their identity, so an unmoved drag can be told apart.
 */
function reshape(
  spec: { kind: 'corner' | 'side' | 'body'; idx: number; start: Point; from: Outline },
  p: Point,
  width: number,
  height: number,
): Outline {
  const { kind, idx, start, from } = spec
  if (kind === 'corner') return from.map((c, i) => (i === idx ? p : c))
  const d: Point = [p[0] - start[0], p[1] - start[1]]
  const moving = kind === 'body' ? [0, 1, 2, 3] : [idx, (idx + 1) % from.length]
  let step = d
  if (kind === 'side') {
    const [a, b] = moving.map((i) => from[i])
    const ex = (b[0] - a[0]) * width
    const ey = (b[1] - a[1]) * height
    const len = Math.hypot(ex, ey) || 1
    const [nx, ny] = [-ey / len, ex / len]
    const along = d[0] * width * nx + d[1] * height * ny
    step = [(nx * along) / width, (ny * along) / height]
  }
  const [dx, dy] = clampMove(
    moving.map((i) => from[i]),
    step,
  )
  return from.map((c, i) => (moving.includes(i) ? [round4(c[0] + dx), round4(c[1] + dy)] : c))
}

function resolveImageUrl(url: string | null | undefined): string {
  if (!url) return ''
  if (url.startsWith('/api/') || url.startsWith('/_test/')) {
    const base = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '')
    return `${base}${url}`
  }
  return url
}

/** The object a signed URL points at: the URL without its signature (the query string). */
function objectOf(url: string | null): string | null {
  return url?.split('?')[0] ?? null
}

/** A notice that clears itself after `ms`, so old news does not pile up under the photo. */
function useTransientNotice(ms: number) {
  const [notice, setNotice] = useState<string | null>(null)
  useEffect(() => {
    if (notice === null) return
    const timer = setTimeout(() => setNotice(null), ms)
    return () => clearTimeout(timer)
  }, [notice, ms])
  return [notice, setNotice] as const
}

/**
 * Whether the admin has mapped this lot already: it was published, or it has a space that isn't a
 * new stall Find stalls proposed and nobody has reviewed yet.
 */
/**
 * Corners clicked one at a time, numbered in order and joined by a dashed line: a new space's outline, or
 * a custom crop's shape. A shape that can be closed shows the closing side too, and its first corner rings.
 */
function CornerClicks({
  points,
  width,
  height,
  unitsPerPx,
  testId,
  closable = false,
}: {
  points: Point[]
  width: number
  height: number
  unitsPerPx: number
  testId: string
  closable?: boolean
}) {
  const coords = points.map((p) => `${p[0] * width},${p[1] * height}`).join(' ')
  return (
    <g className={`ref-clicks${closable ? ' ref-clicks--closable' : ''}`} data-testid={testId}>
      {closable ? (
        <polygon points={coords} fill="none" stroke="var(--accent)" strokeWidth={2.5} strokeDasharray="4 4" />
      ) : (
        <polyline points={coords} fill="none" stroke="var(--accent)" strokeWidth={2.5} strokeDasharray="4 4" />
      )}
      {points.map((pt, i) => (
        <g key={i} className={i === 0 && closable ? 'ref-clicks__first' : undefined}>
          <circle
            cx={pt[0] * width}
            cy={pt[1] * height}
            r={11 * unitsPerPx}
            fill="var(--accent)"
            stroke="#ffffff"
            strokeWidth={2}
          />
          <text
            x={pt[0] * width}
            y={pt[1] * height}
            fill="#ffffff"
            fontSize={11 * unitsPerPx}
            fontWeight="bold"
            textAnchor="middle"
            dominantBaseline="central"
          >
            {i + 1}
          </text>
        </g>
      ))}
    </g>
  )
}

function isMapped(draft: DraftLayout): boolean {
  if (draft.basedOnVersion !== null) return true
  const unreviewed = (id: string) =>
    draft.viewpoints.some((v) => {
      const review = v.outlineReview?.[id]
      return review?.newSpace === true && review.status === 'pending'
    })
  return draft.spaces.some((sp) => !sp.retired && !unreviewed(sp.spaceId))
}

export function ReferencePhotoPanel({
  lotId,
  draft,
  viewId,
  onViewChange,
  onChange,
  onReferenceUploaded,
  issues,
  selectedSpaceId,
  onSelectSpace,
  hoveredSpaceId,
  onHoverSpace,
  onSave,
  grid = null,
  snap = false,
  onRelaid,
  publishedSpaceIds = NO_IDS,
  selectedSpaceIds = NO_IDS,
  onSelectSpaces,
}: ReferencePhotoPanelProps) {
  const currentViewId = viewId ?? draft.viewpoints[0]?.viewId ?? null
  const currentViewpoint = draft.viewpoints.find((v) => v.viewId === currentViewId) ?? null

  const fileInputId = useId()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)

  const [isAddingViewpoint, setIsAddingViewpoint] = useState(false)
  const [newViewpointName, setNewViewpointName] = useState('')
  const [isUploading, setIsUploading] = useState(false)
  const [uploadProgress, setUploadProgress] = useState(0)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  // A refused outline or corner drag; the next one that works clears it (upload errors stay in errorMsg).
  const [drawError, setDrawError] = useState<string | null>(null)
  const [replaceWarning, setReplaceWarning] = useTransientNotice(8000)
  const [statusNotice, setStatusNotice] = useTransientNotice(4000)

  // Signed URLs change on every draft GET and PUT, but the photo only changes with its object
  // (keys are content-addressed). Once a photo has loaded, keep its URL while the object is the
  // same, so a save neither refetches the photo nor blanks it. Until then, take the newest URL:
  // it replaces one that failed or expired.
  const referenceUrl = currentViewpoint?.referenceImage?.url ?? null
  const [photoSrc, setPhotoSrc] = useState(referenceUrl)
  const [photoState, setPhotoState] = useState<'loading' | 'loaded' | 'error'>('loading')
  const [photoAttempt, setPhotoAttempt] = useState(0)
  if (
    referenceUrl !== photoSrc &&
    (photoState !== 'loaded' || objectOf(referenceUrl) !== objectOf(photoSrc))
  ) {
    setPhotoSrc(referenceUrl)
    setPhotoState('loading')
  }

  // Cropping the photo to the lot: the crop drawn so far, and "save crop for future uploads?". Crop opens a
  // menu of shapes: a rectangle dragged out and resized, or a custom shape clicked corner by corner the way a
  // new space is (`cropPoints` are its corners until it is closed into `cropBox`).
  const [cropMenu, setCropMenu] = useState(false)
  const cropMenuRef = useRef<HTMLSpanElement>(null)
  const [cropping, setCropping] = useState(false)
  const [cropShape, setCropShape] = useState<CropShape>('rectangle')
  const [cropBox, setCropBox] = useState<Crop | null>(null)
  const [cropPoints, setCropPoints] = useState<Point[]>([])
  const [keepCropDraft, setKeepCropDraft] = useState(false)
  // Enter closes the custom shape from the key handler, with the newest corners (set after each render).
  const closeCropRef = useRef<(pts: Point[]) => void>(() => {})
  // Switching viewpoint ends cropping: a crop frames one camera position.
  const [cropView, setCropView] = useState(currentViewId)
  if (cropView !== currentViewId) {
    setCropView(currentViewId)
    setCropping(false)
    setCropMenu(false)
    setCropPoints([])
  }
  // The shape menu closes on a press anywhere else, or Esc.
  useEffect(() => {
    if (!cropMenu) return
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !cropMenuRef.current?.contains(e.target)) setCropMenu(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCropMenu(false)
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [cropMenu])

  // Explicit drawing mode state: true when user is placing corners
  const [isDrawing, setIsDrawing] = useState(false)
  // Partial clicks during corner placement: [p0, p1, p2]
  const [clicks, setClicks] = useState<Point[]>([])

  // Reshaping the selected outline: a corner handle moves one corner, a side handle moves a whole side
  // (resizing the box), and the outline itself moves all four. The shape is worked out from where the
  // drag started, so it never drifts.
  const [dragging, setDragging] = useState(false)
  const [dragCorners, setDragCorners] = useState<Outline | null>(null)
  const dragSpecRef = useRef<{ kind: 'corner' | 'side' | 'body'; idx: number; start: Point; from: Outline } | null>(null)
  const dragCornersRef = useRef<Outline | null>(null)
  const justDraggedRef = useRef(false)

  // A box being dragged out on the photo (two opposite corners), and how to end that drag early.
  const [box, setBox] = useState<[Point, Point] | null>(null)
  const stopBox = useRef<(() => void) | null>(null)
  useEffect(() => () => stopBox.current?.(), [])
  // When a box drag was last released over the photo. The click a mouse sends right after must not place a
  // corner; a touch drag sends none, so the window is short rather than a flag that waits for a click.
  const boxReleasedAt = useRef(-Infinity)

  const selectedSpace = draft.spaces.find((s) => s.spaceId === selectedSpaceId) ?? null
  /**
   * Shift+click adds a space to the selection, or takes it out (the one selected alone joins too);
   * a plain click selects just that space.
   */
  const pickSpace = (spaceId: string, shift: boolean) => {
    if (shift && onSelectSpaces) {
      const next = new Set(selectedSpaceIds)
      if (selectedSpaceId) next.add(selectedSpaceId)
      if (next.has(spaceId)) next.delete(spaceId)
      else next.add(spaceId)
      onSelectSpace(null)
      onSelectSpaces(next)
      return
    }
    onSelectSpace(spaceId)
  }
  const selectedOutline =
    (currentViewpoint && selectedSpaceId && currentViewpoint.outlines[selectedSpaceId]) || null
  const selectedReview =
    (currentViewpoint && selectedSpaceId && currentViewpoint.outlineReview?.[selectedSpaceId]) || null
  const isSelectedProposedPending = selectedReview?.status === 'pending'
  // Corners and boxes go to the selected space while it is being outlined; otherwise they add a new space.
  const drawingSelected = Boolean(selectedSpace && !selectedSpace.retired && (isDrawing || clicks.length > 0))
  // Where the selected space should be on this photo, going by the schematic and the spaces already outlined.
  const suggestion =
    currentViewpoint && selectedSpace && !selectedSpace.retired && !selectedOutline
      ? suggestOutline(draft, currentViewpoint, selectedSpace.spaceId)
      : null

  // The server reads the size from the photo itself, so it matches the picture. Every upload and
  // seeded viewpoint records one; the fallback only covers a viewpoint stored without it.
  const svgWidth = currentViewpoint?.referenceImage?.width ?? 1000
  const svgHeight = currentViewpoint?.referenceImage?.height ?? 750

  // When selected space or viewpoint changes, reset clicks and set drawing mode accordingly
  useEffect(() => {
    setClicks([])
    setDrawError(null)
    if (selectedSpace && !selectedSpace.retired && !selectedOutline) {
      setIsDrawing(true)
    } else {
      setIsDrawing(false)
    }
  }, [selectedSpaceId, currentViewId, selectedOutline === null])

  // US-08 #3 "the change is saved to the draft": an outline change (drawn, dragged, deleted,
  // accepted or rejected) is saved as soon as it is made, not left for Save or autosave.
  const commitOutlines = (next: DraftLayout, shift?: { dx: number; dy: number }) => {
    onChange(next, shift && (shift.dx !== 0 || shift.dy !== 0) ? shift : undefined)
    void onSave?.()
  }

  // Keyboard shortcuts:
  // - Esc: cancel clicks, exit drawing mode, or deselect space
  // - Backspace / Delete / Ctrl+Z: undo last placed point (solves misclicking!)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // While cropping, keys work on the crop: a custom shape's corners as on a new space's, Enter closes
      // the shape, and Esc with no corners placed stops cropping.
      if (cropping) {
        const undo = e.key === 'Backspace' || e.key === 'Delete' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z')
        if (cropPoints.length > 0 && (e.key === 'Escape' || e.key === 'Enter' || undo)) {
          e.preventDefault()
          e.stopImmediatePropagation()
          if (e.key === 'Escape') setCropPoints([])
          else if (e.key === 'Enter') closeCropRef.current(cropPoints)
          else setCropPoints((prev) => prev.slice(0, -1))
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopImmediatePropagation()
          setCropping(false)
        }
        return
      }
      if (clicks.length > 0) {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopImmediatePropagation()
          setClicks([])
          setDrawError(null)
          if (selectedOutline) setIsDrawing(false)
        } else if (
          e.key === 'Backspace' ||
          e.key === 'Delete' ||
          ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z')
        ) {
          e.preventDefault()
          e.stopImmediatePropagation()
          setClicks((prev) => prev.slice(0, -1))
        }
      } else if (e.key === 'Escape') {
        if (isDrawing) {
          setIsDrawing(false)
        } else if (selectedSpaceId) {
          onSelectSpace(null)
        } else if (selectedSpaceIds.size > 0) {
          onSelectSpaces?.(NO_IDS)
        }
      }
    }
    // Capture phase: this runs before the page's own Ctrl+Z (draft undo) on window, whatever order
    // the two were registered in, so stopImmediatePropagation keeps one key press from undoing a
    // corner and a draft edit.
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [clicks.length, isDrawing, selectedOutline, selectedSpaceId, onSelectSpace, selectedSpaceIds, onSelectSpaces, cropping, cropPoints])

  // Zoom into the photo: the stage holding the photo and its outlines is scaled by k and shifted by
  // (tx, ty) screen pixels inside the frame. Ctrl/Cmd + scroll zooms at the pointer; scrolling or a
  // middle-button drag pans while zoomed. Each viewpoint starts unzoomed.
  const frameRef = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState({ viewId: currentViewId, k: 1, tx: 0, ty: 0 })
  const view = zoom.viewId === currentViewId ? zoom : { viewId: currentViewId, k: 1, tx: 0, ty: 0 }
  /** Keep the zoomed photo covering the frame. */
  const clampZoom = (k: number, tx: number, ty: number) => {
    const box = frameRef.current?.getBoundingClientRect()
    const w = box?.width ?? 0
    const h = box?.height ?? 0
    return { viewId: currentViewId, k, tx: Math.min(0, Math.max(w - w * k, tx)), ty: Math.min(0, Math.max(h - h * k, ty)) }
  }
  /** Zoom by `factor` (1x to 8x) keeping the photo point under (clientX, clientY), or the middle, still. */
  const zoomPhoto = (factor: number, clientX?: number, clientY?: number) => {
    const box = frameRef.current?.getBoundingClientRect()
    if (!box) return
    const px = (clientX ?? box.left + box.width / 2) - box.left
    const py = (clientY ?? box.top + box.height / 2) - box.top
    const k = Math.min(8, Math.max(1, view.k * factor))
    setZoom(clampZoom(k, px - ((px - view.tx) / view.k) * k, py - ((py - view.ty) / view.k) * k))
  }
  const panPhoto = (dx: number, dy: number) => setZoom(clampZoom(view.k, view.tx + dx, view.ty + dy))
  const zoomRef = useRef({ zoomPhoto, panPhoto, k: view.k })
  useEffect(() => {
    zoomRef.current = { zoomPhoto, panPhoto, k: view.k }
  })
  const hasPhoto = Boolean(currentViewpoint?.referenceImage)
  useEffect(() => {
    const frame = frameRef.current
    if (!frame) return
    // React's onWheel is passive; preventDefault needs a native listener.
    const onWheel = (e: WheelEvent) => {
      const { zoomPhoto: z, panPhoto: p, k } = zoomRef.current
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        z(Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY)
      } else if (k > 1) {
        e.preventDefault()
        p(-e.deltaX, -e.deltaY)
      }
    }
    frame.addEventListener('wheel', onWheel, { passive: false })
    return () => frame.removeEventListener('wheel', onWheel)
  }, [hasPhoto])
  const stopPan = useRef<(() => void) | null>(null)
  useEffect(() => () => stopPan.current?.(), [])
  const startPhotoPan = (e: React.PointerEvent) => {
    if (e.button !== 1) return
    e.preventDefault()
    stopPan.current?.()
    let last = [e.clientX, e.clientY]
    const onMove = (ev: PointerEvent) => {
      zoomRef.current.panPhoto(ev.clientX - last[0], ev.clientY - last[1])
      last = [ev.clientX, ev.clientY]
    }
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      stopPan.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    stopPan.current = stop
  }

  // Photo units per screen pixel. The photo is drawn far smaller than its pixel size (a 2000 px drone
  // photo in a 600 px panel), so handles and markers are sized from this to stay grabbable on screen.
  const [unitsPerPx, setUnitsPerPx] = useState(1)
  useEffect(() => {
    const svg = svgRef.current
    if (!svg) return
    const measure = () => {
      const w = svg.getBoundingClientRect().width
      if (w > 0) setUnitsPerPx(svgWidth / w)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(svg)
    return () => observer.disconnect()
  }, [svgWidth, hasPhoto, view.k])

  // Global pointer listeners while reshaping the selected outline
  useEffect(() => {
    if (!dragging) return

    const handlePointerMove = (e: PointerEvent) => {
      const spec = dragSpecRef.current
      if (!spec || !svgRef.current) return
      justDraggedRef.current = true
      const p = getSvgPoint(svgRef.current, e.clientX, e.clientY, svgWidth, svgHeight)
      const updated = reshape(spec, p, svgWidth, svgHeight)
      dragCornersRef.current = updated
      setDragCorners(updated)
    }

    const handlePointerUp = () => {
      const finalCorners = dragCornersRef.current
      // A drag that ends where it began (or pushes against the photo edge) changes nothing, so it must
      // not mark the outline drawn or move the schematic.
      const stored = currentViewpoint && selectedSpaceId ? currentViewpoint.outlines[selectedSpaceId] : undefined
      const moved =
        finalCorners !== null &&
        currentViewpoint !== null &&
        selectedSpaceId !== null &&
        finalCorners.some((p, i) => !stored?.[i] || p[0] !== stored[i][0] || p[1] !== stored[i][1])
      if (moved && !isValidQuad(finalCorners)) {
        // A corner dragged across the opposite edge: publishing would reject it, so keep the old outline.
        setDrawError('That would cross the outline over itself. Drag the corner back to its side.')
      } else if (moved && currentViewpoint && selectedSpaceId) {
        setDrawError(null)
        // Keep corner handle indices stable without reordering
        const nextOutlines = { ...currentViewpoint.outlines, [selectedSpaceId]: finalCorners }
        // An accepted outline the admin has corrected by hand is theirs: it now anchors the photo <-> schematic
        // fit (sync.ts). A proposal still waiting for review stays one.
        const review = currentViewpoint.outlineReview?.[selectedSpaceId]
        const nextReview =
          review?.status === 'pending'
            ? currentViewpoint.outlineReview
            : { ...currentViewpoint.outlineReview, [selectedSpaceId]: { source: 'drawn' as const, status: 'accepted' as const } }
        const nextVps = draft.viewpoints.map((v) =>
          v.viewId === currentViewpoint.viewId ? { ...v, outlines: nextOutlines, outlineReview: nextReview } : v,
        )
        // The schematic rect (and the other photos) follow the outline.
        const followed = followOutline(draft, { ...draft, viewpoints: nextVps }, currentViewpoint.viewId, selectedSpaceId, grid, snap)
        if (followed.note) setStatusNotice(followed.note)
        // commitOutlines, spelled out so this effect's dependencies stay listed
        onChange(followed.draft, followed.dx !== 0 || followed.dy !== 0 ? { dx: followed.dx, dy: followed.dy } : undefined)
        void onSave?.()
      }
      dragSpecRef.current = null
      dragCornersRef.current = null
      setDragging(false)
      setDragCorners(null)
      if (justDraggedRef.current) {
        setTimeout(() => {
          justDraggedRef.current = false
        }, 150)
      }
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
    }
  }, [dragging, currentViewpoint, selectedSpaceId, draft, onChange, onSave, svgWidth, svgHeight, grid, snap, setStatusNotice])

  /** Start reshaping the selected outline from a handle or the outline itself. */
  const startOutlineDrag = (e: React.PointerEvent, kind: 'corner' | 'side' | 'body', idx: number) => {
    if (e.button !== 0 || !selectedOutline || !svgRef.current) return
    e.stopPropagation()
    e.preventDefault()
    const from = [...selectedOutline]
    dragSpecRef.current = { kind, idx, start: getSvgPoint(svgRef.current, e.clientX, e.clientY, svgWidth, svgHeight), from }
    dragCornersRef.current = from
    setDragCorners(from)
    setDragging(true)
    justDraggedRef.current = false
  }

  const handleAddViewpoint = (e: React.FormEvent) => {
    e.preventDefault()
    const name = newViewpointName.trim()
    if (!name) return

    const existingNums = draft.viewpoints
      .map((v) => {
        const m = v.viewId.match(/^V(\d+)$/)
        return m ? parseInt(m[1], 10) : 0
      })
      .filter((n) => !isNaN(n))
    const nextNum = existingNums.length > 0 ? Math.max(...existingNums) + 1 : draft.viewpoints.length + 1
    const nextViewId = `V${nextNum}`

    const newVp: DraftViewpoint = {
      viewId: nextViewId,
      name,
      referenceImage: null,
      outlines: {},
      outlineReview: {},
    }

    const nextDraft: DraftLayout = {
      ...draft,
      viewpoints: [...draft.viewpoints, newVp],
    }

    setNewViewpointName('')
    setIsAddingViewpoint(false)
    onChange(nextDraft)
    onViewChange(nextViewId)
    void onSave?.().then((saved) => {
      // Viewpoints cannot be removed once saved, and a photo upload needs the viewpoint stored.
      if (!saved) setErrorMsg(`${name} (${nextViewId}) is not saved yet. Save the draft to keep it.`)
    })
  }

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file || !currentViewpoint) return

    setErrorMsg(null)
    if (file.type !== 'image/jpeg' && file.type !== 'image/png') {
      setErrorMsg('Photos must be JPEG or PNG')
      return
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setErrorMsg(TOO_LARGE_MESSAGE)
      return
    }

    const hadPreviousImage = Boolean(currentViewpoint.referenceImage)
    setIsUploading(true)
    setUploadProgress(0)

    try {
      if (onSave) {
        const saved = await onSave()
        if (!saved) {
          setIsUploading(false)
          return
        }
      }

      const sha256 = await sha256Hex(file)

      // 1. Reserve slot
      const slot = await api.post<ReferenceUploadSlot>(
        `/admin/lots/${lotId}/views/${currentViewpoint.viewId}/reference`,
        { contentType: file.type, sizeBytes: file.size, sha256 },
      )

      // 2. PUT file with progress
      await putFile(
        slot.uploadUrl,
        file,
        (fraction) => setUploadProgress(fraction),
        'public, max-age=31536000, immutable',
      )

      // 3. Complete upload; the server reads the photo's size from the file
      const completed = await api.post<ReferenceCompleteResponse>(
        `/admin/lots/${lotId}/views/${currentViewpoint.viewId}/reference/complete`,
        { sha256 },
      )

      if (hadPreviousImage) {
        setReplaceWarning('Check outlines: the photo changed.')
      }

      // The page applies the stored photo to its latest draft and refetches the rest. Do not rebuild
      // the draft here: `draft` is from before the save above, so its revision is stale by now.
      onReferenceUploaded({ lotId, viewId: completed.viewId, referenceImage: completed.referenceImage })
      // Find the stalls on it straight away (HDD §4.6), as if the admin had pressed Find stalls.
      void finder.find(undefined, true)
    } catch (err) {
      setErrorMsg(errorMessage(err))
    } finally {
      setIsUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  const handleReloadPhoto = () => {
    // Remount the image to retry, and fetch fresh signed URLs: an expired one gets a 403.
    setPhotoState('loading')
    setPhotoAttempt((n) => n + 1)
    onReferenceUploaded()
  }

  /** A finished outline (4 clicked corners or a dragged box): the selected space's, or a new space. */
  const finishOutline = (outline: Outline) => {
    if (!currentViewpoint) return
    if (!isValidQuad(outline)) {
      // The first three clicks stay; only the fourth is refused.
      setDrawError('Those corners do not make a four-sided shape. Click a different fourth corner.')
      return
    }
    setDrawError(null)
    setClicks([])
    setIsDrawing(false)
    if (!drawingSelected || !selectedSpace) {
      const { draft: next, space, dx, dy, note } = addSpaceFromOutline(draft, currentViewpoint.viewId, outline, grid)
      commitOutlines(next, { dx, dy })
      onSelectSpace(space.spaceId)
      // A bare "Now C-06" adds nothing to "Added C-06"; anything more (a renumbered row, a duplicate) is shown.
      setStatusNotice(note && !/^Now \S+$/.test(note) ? `Added ${space.label}. ${note}` : `Added ${space.label} to the schematic`)
      return
    }
    const nextOutlines = {
      ...currentViewpoint.outlines,
      [selectedSpace.spaceId]: outline,
    }
    const nextReview = {
      ...currentViewpoint.outlineReview,
      [selectedSpace.spaceId]: { source: 'drawn' as const, status: 'accepted' as const },
    }
    const nextVps = draft.viewpoints.map((v) =>
      v.viewId === currentViewpoint.viewId
        ? { ...v, outlines: nextOutlines, outlineReview: nextReview }
        : v,
    )
    // A redrawn outline moves the space on the schematic the same way; a first outline moves nothing.
    const followed = followOutline(draft, { ...draft, viewpoints: nextVps }, currentViewpoint.viewId, selectedSpace.spaceId, grid, snap)
    setStatusNotice(followed.note ?? `${selectedSpace.label} outlined in ${currentViewpoint.viewId}`)
    commitOutlines(followed.draft, followed)
  }

  // A box drag ends after the render it started in; it finishes with the newest draft and selection.
  const finishOutlineRef = useRef(finishOutline)
  useEffect(() => {
    finishOutlineRef.current = finishOutline
  })

  const handleSvgClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (cropping) {
      if (cropShape === 'custom' && svgRef.current) {
        addCropPoint(getSvgPoint(svgRef.current, e.clientX, e.clientY, svgWidth, svgHeight))
      }
      return
    }
    if (performance.now() - boxReleasedAt.current < BOX_CLICK_WINDOW_MS) {
      boxReleasedAt.current = -Infinity
      return
    }
    if (justDraggedRef.current) {
      justDraggedRef.current = false
      return
    }
    if (!currentViewpoint || !svgRef.current) return

    // A click on empty photo while a space is selected (and not being outlined) clears the selection;
    // with nothing selected, clicks place the corners of a new space.
    if (!drawingSelected && clicks.length === 0 && selectedSpace) {
      onSelectSpace(null)
      return
    }

    const point = getSvgPoint(svgRef.current, e.clientX, e.clientY, svgWidth, svgHeight)

    const nextClicks = [...clicks, point]
    if (nextClicks.length < 4) {
      setClicks(nextClicks)
      if (drawingSelected) setIsDrawing(true)
    } else {
      finishOutline(orderClockwise(nextClicks))
    }
  }

  /** While cropping, a drag on the photo draws the crop (replacing the one shown). */
  const startCropDrag = (svg: SVGSVGElement, start: Point) => {
    const onMove = (ev: PointerEvent) => {
      const next = cropFromBox(start, getSvgPoint(svg, ev.clientX, ev.clientY, svgWidth, svgHeight))
      if (next) setCropBox(next)
    }
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      stopBox.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    stopBox.current = stop
  }

  /**
   * A custom crop's next corner. Clicking the first corner again (with 3 or more placed) closes the shape.
   * While a closed shape is shown, clicks do nothing: its corners are dragged, or Redraw starts again.
   */
  const addCropPoint = (pt: Point) => {
    if (cropBox) return
    if (cropPoints.length >= 3) {
      const [fx, fy] = cropPoints[0]
      if (Math.hypot((pt[0] - fx) * svgWidth, (pt[1] - fy) * svgHeight) / unitsPerPx <= CLOSE_CROP_PX) {
        closeCropShape(cropPoints)
        return
      }
    }
    if (cropPoints.length >= MAX_CROP_POINTS) return
    setDrawError(null)
    setCropPoints([...cropPoints, pt])
  }

  /** Close the custom crop's corners into a shape, or say why they make none. */
  const closeCropShape = (pts: Point[]) => {
    if (pts.length < 3) {
      setDrawError('A crop needs at least 3 corners. Click round the parking lot.')
      return
    }
    const next = cropFromPolygon(pts)
    if (!next) {
      setDrawError('That shape crosses itself or is too small to crop to. Undo a corner and click a different one.')
      return
    }
    setDrawError(null)
    setCropBox(next)
    setCropPoints([])
  }
  useEffect(() => {
    closeCropRef.current = closeCropShape
  })

  /** Drag a crop handle (a rectangle's side or corner, a custom shape's corner, or the crop itself). */
  const startCropEdit = (e: React.PointerEvent, edit: (from: Crop, start: Point, at: Point) => Crop) => {
    const svg = svgRef.current
    if (e.button !== 0 || !svg || !cropBox) return
    e.stopPropagation()
    e.preventDefault()
    stopBox.current?.()
    const from = cropBox
    const start = getSvgPoint(svg, e.clientX, e.clientY, svgWidth, svgHeight)
    const onMove = (ev: PointerEvent) => {
      setCropBox(edit(from, start, getSvgPoint(svg, ev.clientX, ev.clientY, svgWidth, svgHeight)))
    }
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
      stopBox.current = null
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    stopBox.current = stop
  }

  /** Start cropping with the shape picked from the Crop menu, from the saved crop when it has that shape. */
  const startCropping = (shape: CropShape) => {
    if (!currentViewpoint) return
    const saved = currentViewpoint.crop ?? null
    setCropMenu(false)
    setCropShape(shape)
    setCropPoints([])
    setDrawError(null)
    // A rectangle starts from the saved crop's box (a custom shape's too); a custom shape from a saved one.
    if (shape === 'rectangle') setCropBox(saved ? { x: saved.x, y: saved.y, w: saved.w, h: saved.h } : null)
    else setCropBox(saved?.polygon ? saved : null)
    setKeepCropDraft(currentViewpoint.keepCrop ?? false)
    setClicks([])
    setIsDrawing(false)
    onSelectSpace(null)
    setCropping(true)
  }

  const stopCropping = () => {
    setCropping(false)
    setCropPoints([])
    setDrawError(null)
  }

  /** Store the crop (or none) on this viewpoint and save, so Find stalls on the server sees it too. */
  const commitCrop = (crop: Crop | null) => {
    if (!currentViewpoint) return
    onChange(withCrop(draft, currentViewpoint.viewId, crop, keepCropDraft))
    stopCropping()
    setStatusNotice(
      crop === null
        ? `Crop cleared. Find stalls looks at the whole photo in ${currentViewpoint.viewId}.`
        : keepCropDraft
          ? `Cropped. New photos for ${currentViewpoint.viewId} keep this crop.`
          : `Cropped. Find stalls looks only inside the crop in ${currentViewpoint.viewId}.`,
    )
    void onSave?.()
  }

  /** Press on empty photo: a drag draws a box (for the space being outlined, or a new one); a click falls through to handleSvgClick. */
  const handleSvgPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    const svg = svgRef.current
    if (e.button !== 0 || clicks.length > 0 || !svg || !currentViewpoint) return
    if ((e.target as Element).closest('.ref-space-polygon:not(.ref-space-polygon--inert), .ref-handles')) return
    stopBox.current?.()
    const { clientX: x0, clientY: y0 } = e
    const start = getSvgPoint(svg, x0, y0, svgWidth, svgHeight)
    if (cropping) {
      // A rectangle is dragged out; a custom shape's corners are clicked (handleSvgClick).
      if (cropShape === 'rectangle') startCropDrag(svg, start)
      return
    }
    let moved = false
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < BOX_THRESHOLD_PX) return
      moved = true
      setBox([start, getSvgPoint(svg, ev.clientX, ev.clientY, svgWidth, svgHeight)])
    }
    const onUp = (ev: PointerEvent) => {
      stop()
      if (!moved) return
      if (ev.target instanceof Node && svg.contains(ev.target)) boxReleasedAt.current = performance.now()
      const outline = boxOutline(start, getSvgPoint(svg, ev.clientX, ev.clientY, svgWidth, svgHeight))
      if (outline) finishOutlineRef.current(outline)
    }
    const stop = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', stop)
      stopBox.current = null
      setBox(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', stop)
    stopBox.current = stop
  }

  /**
   * Sync on or off for these spaces only (setSynced): with it off, an outline moved here leaves the
   * schematic alone, and the space moved on the schematic leaves its outline here. Nothing moves now.
   */
  const handleSync = (spaceIds: string[], on: boolean) => {
    const next = setSynced(draft, spaceIds, on)
    if (next === draft) return
    commitOutlines(next)
    const one = spaceIds.length === 1 ? draft.spaces.find((s) => s.spaceId === spaceIds[0]) : null
    const who = one ? one.label.trim() || 'This space' : `${spaceIds.length} spaces`
    setStatusNotice(
      on
        ? `Sync on for ${who}: the photo and the schematic move together again from here`
        : `Sync off for ${who}: move it on the photo or the schematic and the other stays put`,
    )
  }

  /** Put the selected space's schematic box in the cell its outline is in on this photo (placeFromPhoto). */
  const handleMatchToPhoto = () => {
    if (!currentViewpoint || !selectedSpace || !grid) return
    const placed = placeFromPhoto(draft, currentViewpoint.viewId, selectedSpace.spaceId, grid)
    if (placed.draft !== draft) commitOutlines(placed.draft, placed)
    if (placed.note) setStatusNotice(placed.note)
  }

  const handleUseSuggestion = () => {
    if (!currentViewpoint || !selectedSpace || !suggestion) return
    const id = selectedSpace.spaceId
    const nextVps = draft.viewpoints.map((v) =>
      v.viewId === currentViewpoint.viewId
        ? {
            ...v,
            outlines: { ...v.outlines, [id]: suggestion },
            outlineReview: { ...v.outlineReview, [id]: { source: 'proposed' as const, status: 'accepted' as const } },
          }
        : v,
    )
    setIsDrawing(false)
    setStatusNotice(`${selectedSpace.label} outlined in ${currentViewpoint.viewId}. Drag its corners to fit.`)
    commitOutlines({ ...draft, viewpoints: nextVps })
  }

  const handleUndoPoint = () => {
    setClicks((prev) => prev.slice(0, -1))
  }

  const handleDeleteOutline = (spaceId: string) => {
    if (!currentViewpoint) return
    const { [spaceId]: _, ...remOutlines } = currentViewpoint.outlines
    const { [spaceId]: __, ...remReview } = currentViewpoint.outlineReview ?? {}
    const nextVps = draft.viewpoints.map((v) =>
      v.viewId === currentViewpoint.viewId
        ? { ...v, outlines: remOutlines, outlineReview: remReview }
        : v,
    )
    commitOutlines({ ...draft, viewpoints: nextVps })
    const sp = draft.spaces.find((s) => s.spaceId === spaceId)
    setStatusNotice(`Removed outline for ${sp?.label ?? spaceId}`)
  }

  /** Remove spaces from the lot, as the schematic does: both panels show it (removeSpaces). */
  const handleRemoveSpaces = (spaceIds: string[]) => {
    if (spaceIds.length === 0) return
    const labels = spaceIds.map((id) => draft.spaces.find((s) => s.spaceId === id)?.label ?? id)
    const retired = spaceIds.filter((id) => !canDeleteSpace(id, draft.basedOnVersion, publishedSpaceIds)).length
    commitOutlines(removeSpaces(draft, spaceIds, publishedSpaceIds))
    if (selectedSpaceId && spaceIds.includes(selectedSpaceId)) onSelectSpace(null)
    onSelectSpaces?.(NO_IDS)
    const what = labels.length <= 3 ? labels.join(', ') : `${labels.length} spaces`
    setStatusNotice(
      retired === 0
        ? `Removed ${what} from the lot`
        : retired === spaceIds.length
          ? `Retired ${what} (published, so kept in the history); they leave the map when you publish`
          : `Removed ${what}; ${retired} published ${retired === 1 ? 'one is' : 'ones are'} retired`,
    )
  }

  const handleAcceptProposals = (spaceIds: string[]) => {
    if (!currentViewpoint || spaceIds.length === 0) return
    commitOutlines(acceptProposals(draft, currentViewpoint.viewId, spaceIds))
    const one = spaceIds.length === 1 && draft.spaces.find((s) => s.spaceId === spaceIds[0])
    setStatusNotice(
      one
        ? `Accepted proposed outline for ${one.label}`
        : `Accepted ${spaceIds.length} proposed outlines in ${currentViewpoint.viewId}`,
    )
  }
  const handleAcceptProposal = (spaceId: string) => handleAcceptProposals([spaceId])

  const handleRejectProposals = (spaceIds: string[]) => {
    if (!currentViewpoint || spaceIds.length === 0) return
    const { draft: next, removedSpaces } = rejectProposals(draft, currentViewpoint.viewId, spaceIds)
    commitOutlines(next)
    if (selectedSpaceId && !next.spaces.some((s) => s.spaceId === selectedSpaceId)) onSelectSpace(null)
    const one = spaceIds.length === 1 && draft.spaces.find((s) => s.spaceId === spaceIds[0])
    setStatusNotice(
      one
        ? removedSpaces
          ? `Rejected ${one.label}: removed the space`
          : `Removed outline for ${one.label}`
        : `Rejected ${spaceIds.length} proposed outlines in ${currentViewpoint.viewId}`,
    )
  }
  const handleRejectProposal = (spaceId: string) => handleRejectProposals([spaceId])

  // HDD §4.6: the worker finds stalls on the reference photo; they arrive as new spaces with pending
  // proposed outlines, saved at once like any outline edit.
  // Wide stalls on the photo the lot has drawn as several spaces, found by the last Find stalls.
  const [wide, setWide] = useState<{ viewId: string; stalls: WideStall[] } | null>(null)
  // Stalls found from parked cars on a lot the admin has already mapped: laying the lot out from them
  // moves and renames every space, so it waits for the admin to ask.
  const [fromCars, setFromCars] = useState<{
    viewId: string
    stalls: ProposedStall[]
    cars: number
    newIds?: ReadonlySet<string>
  } | null>(null)
  // Stalls the last Find stalls left out because the admin had rejected them, with a way to get them back.
  const [rejectedSkipped, setRejectedSkipped] = useState<{ viewId: string; count: number } | null>(null)
  /**
   * A photo taken at an angle: lay the lot out from the parked cars and the spaces it has, all on the
   * ground (rows levelled, their lean, the empty stalls between cars), so the map matches the photo;
   * cars standing off the rows are put back as proposals where they land in a cell (addLeftOutCars),
   * else left out. False when it can't be done.
   */
  const layOutFromCars = (
    base: DraftLayout,
    viewId: string,
    stalls: ProposedStall[],
    cars: number,
    newIds?: ReadonlySet<string>,
  ): boolean => {
    // The paint next to the cars lies on the ground, so it tells how far the stalls lean.
    const straight = straightenFoundCars(
      base,
      viewId,
      stalls.flatMap((s) => s.paint ?? []),
      stalls as { polygon: Point[]; fromCar?: boolean | null }[],
      newIds,
    )
    if (typeof straight === 'string') {
      setStatusNotice(straight)
      return false
    }
    // The cars left out of the rows go back where the photo puts them, as proposals to check first.
    const found = base.viewpoints.find((v) => v.viewId === viewId)?.outlines ?? {}
    const leftOut = straight.droppedIds.flatMap((id) => (found[id] ? [found[id]] : []))
    const back = addLeftOutCars(straight.draft, viewId, leftOut, fitGrid(straight.draft.spaces))
    onRelaid?.(back.draft)
    commitOutlines(back.draft)
    const kept = cars - straight.dropped
    const stillOut = straight.dropped - back.added
    const count = (n: number) => `${n} ${n === 1 ? 'car' : 'cars'}`
    const parts = [
      `Found ${kept} parked ${kept === 1 ? 'car' : 'cars'} in ${viewId} and laid the lot out from above in ${straight.rows} ${straight.rows === 1 ? 'row' : 'rows'}`,
      straight.found ? `${straight.found} empty ${straight.found === 1 ? 'stall' : 'stalls'} between them` : '',
      back.added ? `${count(back.added)} off the rows added where the photo puts ${back.added === 1 ? 'it' : 'them'}, check ${back.added === 1 ? 'it' : 'those'} first` : '',
      stillOut ? (back.added ? `${stillOut} left out` : `${count(stillOut)} off the rows left out`) : '',
    ].filter(Boolean)
    setStatusNotice(`${parts.join('; ')}. Review them, weakest first.`)
    return true
  }
  const handleStalls = (viewId: string, stalls: ProposedStall[]) => {
    const merged = mergeProposals(draft, viewId, stalls, grid ?? null)
    setWide(merged.wide.length > 0 ? { viewId, stalls: merged.wide } : null)
    setFromCars(null)
    setRejectedSkipped(merged.rejected > 0 ? { viewId, count: merged.rejected } : null)
    if (merged.blocked) {
      setDrawError(merged.blocked)
      return
    }
    const carStalls = stalls.filter((s) => s.fromCar).length > stalls.length / 2
    if (carStalls && merged.added > 0) {
      // A new lot is laid out at once; a mapped one gets the stalls as proposals and a button.
      if (!isMapped(draft)) {
        if (layOutFromCars(merged.draft, viewId, stalls, merged.added, merged.createdIds)) return
      } else {
        setFromCars({ viewId, stalls, cars: merged.added, newIds: merged.createdIds })
      }
    }
    const proposed = merged.added + merged.attached
    if (proposed > 0) commitOutlines(merged.draft, { dx: merged.dx, dy: merged.dy })
    const notes = [
      merged.attached ? `${merged.attached} matched to spaces you have` : '',
      merged.skipped ? `${merged.skipped} already outlined` : '',
      merged.rejected ? `${merged.rejected} you rejected before` : '',
    ].filter(Boolean)
    const extra = notes.length ? ` (${notes.join(', ')})` : ''
    setStatusNotice(
      proposed > 0
        ? `Proposed ${proposed} ${proposed === 1 ? 'stall' : 'stalls'} in ${viewId}${extra}. Review them, weakest first.`
        : stalls.length > 0
          ? `No new stalls found in ${viewId}${extra}`
          : `No stalls found in ${viewId}. Outline them by hand.`,
    )
  }
  const finder = useStallFinder(lotId, currentViewpoint?.viewId ?? null, handleStalls)
  const finding = finder.state.phase === 'running'
  // The crop on the photo: the one being drawn while cropping, else the viewpoint's saved one.
  const shownCrop = cropping ? cropBox : (currentViewpoint?.crop ?? null)

  const outlinedCount = Object.keys(currentViewpoint?.outlines ?? {}).length
  // By label, numbers in order (A-2 before A-10): found stalls get random ids, so stored order is no order.
  const sortedSpaces = [...draft.spaces].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }),
  )
  const proposedCount = Object.values(currentViewpoint?.outlineReview ?? {}).filter(
    (r) => r.status === 'pending',
  ).length
  const activeSpaces = draft.spaces.filter((s) => !s.retired)
  // Counted per space: an outline kept on a retired space does not stand in for an active one.
  const missingCount = activeSpaces.filter((s) => !currentViewpoint?.outlines[s.spaceId]).length

  // Find next unmapped space for streamlined sequence progression
  const nextUnmappedSpace =
    activeSpaces.find((s) => s.spaceId !== selectedSpaceId && !currentViewpoint?.outlines[s.spaceId]) ?? null

  // When user is actively placing points or in drawing mode, existing polygons MUST NOT intercept clicks!
  // Cropping too: a click on the photo then places a crop corner, never selects a space.
  const isActivelyDrawing = isDrawing || clicks.length > 0 || cropping

  const notices = (
    <>
      {errorMsg && (
        <p className="notice notice--error" role="alert">
          {errorMsg}
        </p>
      )}
      {drawError && (
        <p className="notice notice--error" role="alert">
          {drawError}
        </p>
      )}
      {replaceWarning && (
        <p className="notice notice--warn" role="status">
          {replaceWarning}
        </p>
      )}
      {statusNotice && (
        <p className="notice notice--ok" role="status">
          {statusNotice}
        </p>
      )}
      {selectedSpaceIds.size > 0 && currentViewpoint && (
        <div className="notice ref-bulk" role="group" aria-label="Selected spaces" data-testid="bulk-selection">
          <span>
            {selectedSpaceIds.size} {selectedSpaceIds.size === 1 ? 'space' : 'spaces'} selected (Shift+click to add or
            remove)
          </span>{' '}
          <button type="button" className="button button--sm" onClick={() => handleRemoveSpaces([...selectedSpaceIds])}>
            Remove spaces
          </button>{' '}
          {[...selectedSpaceIds].some((id) => currentViewpoint.outlineReview?.[id]?.status === 'pending') && (
            <>
              <button
                type="button"
                className="button button--sm"
                onClick={() => {
                  handleAcceptProposals([...selectedSpaceIds].filter((id) => currentViewpoint.outlineReview?.[id]?.status === 'pending'))
                  onSelectSpaces?.(NO_IDS)
                }}
              >
                Accept proposals
              </button>{' '}
              <button
                type="button"
                className="button button--sm"
                onClick={() => {
                  handleRejectProposals([...selectedSpaceIds].filter((id) => currentViewpoint.outlineReview?.[id]?.status === 'pending'))
                  onSelectSpaces?.(NO_IDS)
                }}
              >
                Reject proposals
              </button>{' '}
            </>
          )}
          <button type="button" className="button button--ghost button--sm" onClick={() => onSelectSpaces?.(NO_IDS)}>
            Clear selection
          </button>
        </div>
      )}
      {fromCars && (
        <div className="notice" role="status" data-testid="lay-out-from-cars">
          <span>
            These stalls came from parked cars on a photo taken at an angle. Laying the lot out from them moves and
            renames every space to match the photo (Undo takes it back).
          </span>{' '}
          <button
            type="button"
            className="button button--sm"
            onClick={() => {
              layOutFromCars(draft, fromCars.viewId, fromCars.stalls, fromCars.cars, fromCars.newIds)
              setFromCars(null)
            }}
          >
            Lay out the lot from the cars
          </button>{' '}
          <button type="button" className="button button--sm" onClick={() => setFromCars(null)}>
            Keep my layout
          </button>
        </div>
      )}
      {rejectedSkipped && rejectedSkipped.viewId === currentViewpoint?.viewId && (
        <div className="notice" role="status" data-testid="rejected-skipped">
          <span>
            Left out {rejectedSkipped.count} {rejectedSkipped.count === 1 ? 'stall' : 'stalls'} you rejected before.
          </span>{' '}
          <button
            type="button"
            className="button button--sm"
            onClick={() => {
              commitOutlines(forgetRejected(draft, rejectedSkipped.viewId))
              setRejectedSkipped(null)
              void finder.find(currentViewpoint?.crop)
            }}
          >
            Propose them again
          </button>{' '}
          <button type="button" className="button button--ghost button--sm" onClick={() => setRejectedSkipped(null)}>
            Dismiss
          </button>
        </div>
      )}
      {wide && (
        <div className="notice notice--warn" role="status" data-testid="wide-stalls">
          <span>
            {wide.stalls.length === 1 ? 'A wide stall on the photo is' : `${wide.stalls.length} wide stalls on the photo are`} drawn as
            more than one space:{' '}
            {wide.stalls.map((w) => w.spaceIds.map((id) => draft.spaces.find((sp) => sp.spaceId === id)?.label ?? id).join(' + ')).join(', ')}.
          </span>{' '}
          <button
            type="button"
            className="button button--sm"
            onClick={() => {
              const live = wide.stalls.filter((w) => w.spaceIds.every((id) => draft.spaces.some((sp) => sp.spaceId === id && !sp.retired)))
              commitOutlines(mergeWideStalls(draft, wide.viewId, live, publishedSpaceIds))
              setStatusNotice(`Merged ${live.length} wide ${live.length === 1 ? 'stall' : 'stalls'} into one space each; review the outline${live.length === 1 ? '' : 's'}.`)
              setWide(null)
            }}
          >
            Merge into one space each
          </button>{' '}
          <button type="button" className="button button--sm" onClick={() => setWide(null)}>
            Keep as drawn
          </button>
        </div>
      )}
      {finding && (
        <p className="notice" role="status" data-testid="finding-stalls">
          Finding stalls in {finder.state.phase === 'running' && finder.state.viewId}… This takes a few seconds.
        </p>
      )}
      {finder.state.phase === 'failed' && (
        <p className="notice notice--error" role="alert">
          Could not find stalls: {finder.state.message}
        </p>
      )}
      {currentViewpoint?.referenceImage && outlinedCount === 0 && finder.state.phase === 'idle' && !isUploading && (
        <div className="notice ref-prompt" role="status" data-testid="find-stalls-prompt">
          <span>Find stalls on this photo? Every stall gets a proposed outline to review.</span>
          <button type="button" className="button button--primary button--sm" onClick={() => void finder.find(currentViewpoint?.crop)}>
            Find stalls
          </button>
        </div>
      )}
      {isUploading && (
        <div className="notice" role="status">
          <p className="hint">
            Uploading reference photo… {Math.round(uploadProgress * 100)}%
          </p>
          <progress className="progress" value={uploadProgress} max={1} />
        </div>
      )}
    </>
  )

  return (
    <section className="mapping-panel ref-panel" aria-label="Reference photo">
      {/* Top Toolbar matching project design */}
      <div className="ref-panel__head">
        <h2>Reference photo</h2>
        <div className="ref-panel__controls">
          <label htmlFor="view-select" className="sr-only">
            Viewpoint
          </label>
          <select
            id="view-select"
            className="ref-select"
            value={currentViewId ?? ''}
            onChange={(e) => onViewChange(e.target.value)}
            disabled={draft.viewpoints.length === 0}
          >
            {draft.viewpoints.map((v) => (
              <option key={v.viewId} value={v.viewId}>
                {v.viewId} ({v.name})
              </option>
            ))}
          </select>
          <button
            type="button"
            className="button button--ghost button--sm"
            onClick={() => setIsAddingViewpoint(true)}
          >
            + Viewpoint
          </button>
          <span className="sr-only">
            {draft.viewpoints.map((v) => `${v.viewId} ${v.name}`).join(', ')}
          </span>

          {currentViewpoint && (
            <>
              <input
                id={fileInputId}
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png"
                className="sr-only"
                onChange={handleFileChange}
                data-testid="reference-file-input"
              />
              {currentViewpoint.referenceImage ? (
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploading}
                >
                  Replace photo
                </button>
              ) : (
                <button
                  type="button"
                  className="button button--primary button--sm"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploading}
                >
                  Upload reference photo
                </button>
              )}
              {currentViewpoint.referenceImage && (
                <span className="ref-crop-menu-anchor" ref={cropMenuRef}>
                  <button
                    type="button"
                    className={`button button--ghost button--sm${cropping || cropMenu ? ' is-active' : ''}`}
                    onClick={() => (cropping ? stopCropping() : setCropMenu((open) => !open))}
                    disabled={isUploading}
                    aria-haspopup="menu"
                    aria-expanded={cropMenu}
                    title="Crop the photo to the lot, so Find stalls skips roofs, roads and fields around it"
                    data-testid="crop-btn"
                  >
                    {currentViewpoint.crop ? 'Edit crop' : 'Crop'}
                  </button>
                  {cropMenu && (
                    <span className="ref-crop-menu" role="menu" aria-label="Crop shape" data-testid="crop-menu">
                      <button
                        type="button"
                        role="menuitem"
                        className="ref-crop-menu__item"
                        onClick={() => startCropping('rectangle')}
                        data-testid="crop-rectangle"
                      >
                        <svg className="ref-crop-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
                          <rect x="3.5" y="5.5" width="17" height="13" rx="1.5" strokeDasharray="3 2.4" />
                        </svg>
                        <span className="ref-crop-menu__text">
                          <span className="ref-crop-menu__label">Rectangle</span>
                          <span className="ref-crop-menu__hint">Drag a box, then resize it</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="ref-crop-menu__item"
                        onClick={() => startCropping('custom')}
                        data-testid="crop-custom"
                      >
                        <svg className="ref-crop-menu__icon" viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M5 7.5 12.5 4 20 9.5 17 19.5 6.5 17.5Z" />
                          <circle cx="5" cy="7.5" r="1.6" />
                          <circle cx="12.5" cy="4" r="1.6" />
                          <circle cx="20" cy="9.5" r="1.6" />
                          <circle cx="17" cy="19.5" r="1.6" />
                          <circle cx="6.5" cy="17.5" r="1.6" />
                        </svg>
                        <span className="ref-crop-menu__text">
                          <span className="ref-crop-menu__label">Custom</span>
                          <span className="ref-crop-menu__hint">Click round the lot, corner by corner</span>
                        </span>
                      </button>
                    </span>
                  )}
                </span>
              )}
              {currentViewpoint.referenceImage && (
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => void finder.find(currentViewpoint?.crop)}
                  disabled={finding || isUploading}
                  title="Propose an outline for every stall from the painted lines and parked cars"
                  data-testid="find-stalls-btn"
                >
                  {finding ? 'Finding stalls…' : 'Find stalls'}
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {cropping && currentViewpoint?.referenceImage && (
        <div className="notice ref-crop-bar" role="group" aria-label="Crop the reference photo" data-testid="crop-bar">
          <span data-testid="crop-prompt">
            {cropShape === 'rectangle'
              ? cropBox
                ? 'Drag the sides or corners to resize the crop, or drag it to move it. Find stalls looks only inside it.'
                : 'Drag a box over the parking lot. Find stalls looks only inside it.'
              : cropBox
                ? 'Drag a corner to reshape the crop, or drag it to move it. Find stalls looks only inside it.'
                : cropPoints.length < 3
                  ? `Click round the parking lot to place the crop's corners (${cropPoints.length} placed).`
                  : `Click corner 1 or press Enter to close the shape (${cropPoints.length} corners). Backspace undoes a corner.`}
          </span>
          <label className="checkbox">
            <input
              type="checkbox"
              checked={keepCropDraft}
              onChange={(e) => setKeepCropDraft(e.target.checked)}
              data-testid="keep-crop"
            />
            Save crop for future uploads?
          </label>
          <span className="ref-crop-bar__actions">
            {cropShape === 'custom' && cropPoints.length > 0 && (
              <>
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => setCropPoints((prev) => prev.slice(0, -1))}
                  aria-label="Undo crop corner"
                >
                  ↶ Undo corner
                </button>
                <button
                  type="button"
                  className="button button--ghost button--sm"
                  onClick={() => closeCropShape(cropPoints)}
                  disabled={cropPoints.length < 3}
                  data-testid="close-crop-shape"
                >
                  Close shape
                </button>
              </>
            )}
            {cropShape === 'custom' && cropBox && (
              <button type="button" className="button button--ghost button--sm" onClick={() => setCropBox(null)} data-testid="redraw-crop">
                Redraw
              </button>
            )}
            <button
              type="button"
              className="button button--primary button--sm"
              onClick={() => commitCrop(cropBox)}
              disabled={cropBox === null}
              data-testid="apply-crop"
            >
              Apply crop
            </button>
            {currentViewpoint.crop && (
              <button type="button" className="button button--ghost button--sm" onClick={() => commitCrop(null)}>
                Clear crop
              </button>
            )}
            <button type="button" className="button button--ghost button--sm" onClick={stopCropping}>
              Cancel
            </button>
          </span>
        </div>
      )}

      {/* + Viewpoint Modal */}
      {isAddingViewpoint && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="modal-add-vp-title">
          <div className="modal">
            <h2 id="modal-add-vp-title">Add Viewpoint</h2>
            <form className="form" onSubmit={handleAddViewpoint}>
              <label>
                Viewpoint Name
                <input
                  type="text"
                  value={newViewpointName}
                  placeholder="e.g. South Corner"
                  maxLength={120}
                  onChange={(e) => setNewViewpointName(e.target.value)}
                  autoFocus
                  required
                />
              </label>
              <div className="modal__actions">
                <button
                  type="button"
                  className="button button--ghost"
                  onClick={() => {
                    setIsAddingViewpoint(false)
                    setNewViewpointName('')
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="button button--primary"
                  disabled={!newViewpointName.trim()}
                >
                  Add Viewpoint
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* With a photo, the notices sit under it (see ref-panel__status) */}
      {!currentViewpoint?.referenceImage && notices}

      {!currentViewpoint && (
        <p className="notice" role="status">
          <span>No viewpoints yet</span>. Add a viewpoint to get started.
        </p>
      )}

      {currentViewpoint && !currentViewpoint.referenceImage && !isUploading && (
        <div className="notice notice--warn ref-no-photo" role="status">
          <p>Viewpoint {currentViewpoint.viewId} has no reference photo.</p>
          <button
            type="button"
            className="button button--primary"
            onClick={() => fileInputRef.current?.click()}
          >
            Upload reference photo
          </button>
        </div>
      )}

      {currentViewpoint && currentViewpoint.referenceImage && (
        <div className="ref-panel__body">
          {/* Photo viewer with SVG overlay */}
          <div
            ref={frameRef}
            className="photo-view"
            style={{ aspectRatio: `${svgWidth} / ${svgHeight}` }}
            onPointerDown={startPhotoPan}
            // The browser's middle-click autoscroll starts on mousedown, not pointerdown.
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault()
            }}
          >
            <div
              className="photo-view__stage"
              style={{ transform: `translate(${view.tx}px, ${view.ty}px) scale(${view.k})` }}
            >
            <img
              key={photoAttempt}
              src={resolveImageUrl(photoSrc)}
              alt={`Reference for ${currentViewpoint.name}`}
              className="photo-view__img"
              decoding="async"
              fetchPriority="high"
              style={{ aspectRatio: `${svgWidth} / ${svgHeight}`, objectFit: 'contain' }}
              onLoad={() => setPhotoState('loaded')}
              onError={() => setPhotoState('error')}
            />
            <svg
              ref={svgRef}
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              preserveAspectRatio="none"
              className={`photo-view__overlay ${isActivelyDrawing || !selectedSpace ? 'photo-view__overlay--drawing' : ''}`}
              onClick={handleSvgClick}
              onPointerDown={handleSvgPointerDown}
              data-testid="photo-svg"
            >
              {/* Existing space polygons */}
              {Object.entries(currentViewpoint.outlines).map(([sId, outline]) => {
                const space = draft.spaces.find((s) => s.spaceId === sId)
                const isSelected = selectedSpaceId === sId
                const isPicked = selectedSpaceIds.has(sId)
                const isHovered = hoveredSpaceId === sId
                const isRetired = space?.retired === true
                const review = currentViewpoint.outlineReview?.[sId]
                const isProposedPending = review?.status === 'pending'
                const hasIssue = issues.some(
                  (iss) =>
                    iss.spaceIds.includes(sId) &&
                    (iss.viewId === null || iss.viewId === currentViewpoint.viewId),
                )

                // If currently clicking a redraw for this space, hide the old polygon so the new clicks are clear
                if (isSelected && clicks.length > 0) {
                  return null
                }

                const activePoints = isSelected && dragCorners ? dragCorners : outline
                const ptsStr = polygonToSvgPoints(activePoints, svgWidth, svgHeight)
                const [cx, cy] = polygonCenter(activePoints, svgWidth, svgHeight)

                let stroke = 'var(--photo-free)'
                let fill = 'rgba(34, 197, 94, 0.22)'
                let strokeWidth = 2.5
                let strokeDasharray = 'none'

                if (hasIssue) {
                  stroke = 'var(--nearly-full)'
                  fill = 'rgba(180, 35, 24, 0.3)'
                  strokeWidth = 3
                } else if (isHovered) {
                  stroke = 'var(--photo-car)'
                  fill = 'rgba(56, 189, 248, 0.3)'
                  strokeWidth = 3.5
                } else if (isSelected || isPicked) {
                  stroke = 'var(--accent)'
                  fill = 'rgba(31, 95, 191, 0.28)'
                  strokeWidth = 3.5
                } else if (isProposedPending) {
                  stroke = 'var(--filling)'
                  fill = 'rgba(168, 98, 0, 0.2)'
                  strokeDasharray = '6 4'
                } else if (isRetired) {
                  stroke = 'var(--no-data)'
                  fill = 'rgba(154, 163, 174, 0.15)'
                  strokeDasharray = '4 4'
                  strokeWidth = 1.75
                }
                // Sync off: drawn with long dashes, so it reads as loose from the schematic.
                if (space?.unsynced && strokeDasharray === 'none') strokeDasharray = '10 5'

                return (
                  <g
                    key={sId}
                    data-testid={`space-polygon-${sId}`}
                    className={`ref-space-polygon ${isHovered ? 'ref-polygon--hovered' : ''} ${isActivelyDrawing ? 'ref-space-polygon--inert' : ''}`}
                    style={{ pointerEvents: isActivelyDrawing ? 'none' : 'auto' }}
                    onPointerEnter={() => !isActivelyDrawing && onHoverSpace(sId)}
                    onPointerLeave={() => !isActivelyDrawing && onHoverSpace(null)}
                    onPointerDown={(e) => {
                      // The selected outline moves as a whole when dragged; a click still just selects.
                      if (isSelected && !isActivelyDrawing) startOutlineDrag(e, 'body', 0)
                    }}
                    onClick={(e) => {
                      if (isActivelyDrawing) return
                      e.stopPropagation()
                      pickSpace(sId, e.shiftKey)
                    }}
                  >
                    <polygon
                      points={ptsStr}
                      stroke={stroke}
                      fill={fill}
                      strokeWidth={strokeWidth}
                      strokeDasharray={strokeDasharray}
                      vectorEffect="non-scaling-stroke"
                    />
                    <text
                      x={cx}
                      y={cy}
                      className="photo-label"
                      textAnchor="middle"
                      dominantBaseline="middle"
                      fontSize={12 * unitsPerPx}
                    >
                      {space?.label ?? sId}
                    </text>
                    {isProposedPending && (
                      <g className="ref-proposal-chip" transform={`translate(${cx}, ${cy + 20})`}>
                        <rect
                          x={-45}
                          y={-10}
                          width={90}
                          height={20}
                          rx={10}
                          fill="var(--surface)"
                          stroke="var(--filling)"
                          strokeWidth={1.5}
                        />
                        <text
                          x={0}
                          y={4}
                          textAnchor="middle"
                          fontSize={10}
                          fontWeight={600}
                          fill="var(--filling)"
                        >
                          Proposed
                        </text>
                      </g>
                    )}
                  </g>
                )
              })}

              {/* Where the selected space should be, going by the schematic */}
              {suggestion && clicks.length === 0 && (
                <polygon
                  className="ref-suggestion"
                  data-testid="suggested-outline"
                  points={polygonToSvgPoints(suggestion, svgWidth, svgHeight)}
                  vectorEffect="non-scaling-stroke"
                />
              )}

              {/* The crop: dims what Find stalls skips (the crop being drawn, else the saved one) */}
              {shownCrop && (
                <g className={`ref-crop${cropping ? ' ref-crop--editing' : ''}`} data-testid="photo-crop">
                  <path
                    className="ref-crop__outside"
                    d={outsideCropPath(shownCrop, svgWidth, svgHeight)}
                    fillRule="evenodd"
                  />
                  <polygon
                    className="ref-crop__edge"
                    points={cropCorners(shownCrop).map(([x, y]) => `${x * svgWidth},${y * svgHeight}`).join(' ')}
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              )}

              {/* A box being dragged out */}
              {box && (
                <rect
                  className="ref-drawbox"
                  data-testid="photo-drawbox"
                  x={Math.min(box[0][0], box[1][0]) * svgWidth}
                  y={Math.min(box[0][1], box[1][1]) * svgHeight}
                  width={Math.abs(box[1][0] - box[0][0]) * svgWidth}
                  height={Math.abs(box[1][1] - box[0][1]) * svgHeight}
                  vectorEffect="non-scaling-stroke"
                />
              )}

              {/* Handles for the selected outline (when not clicking new points): corners reshape it, the
                  squares on its sides move a whole side. Each has a wider invisible ring to grab. */}
              {selectedSpaceId && selectedOutline && clicks.length === 0 && !isDrawing && (
                <g className="ref-handles" data-testid="selected-corner-handles">
                  {(dragCorners ?? selectedOutline).map((corner, idx, pts) => {
                    const next = pts[(idx + 1) % pts.length]
                    const mx = ((corner[0] + next[0]) / 2) * svgWidth
                    const my = ((corner[1] + next[1]) / 2) * svgHeight
                    // A small outline on screen gets smaller grab rings, so a corner's ring never covers
                    // the side handle next to it. Zooming in makes them full size again.
                    const shortest = Math.min(
                      ...pts.map((p, i) => {
                        const q = pts[(i + 1) % pts.length]
                        return Math.hypot((q[0] - p[0]) * svgWidth, (q[1] - p[1]) * svgHeight) / unitsPerPx
                      }),
                    )
                    const hitPx = Math.min(14, Math.max(4, shortest / 4))
                    const side = Math.min(9, Math.max(4, shortest / 4)) * unitsPerPx
                    const stop = (e: React.MouseEvent) => {
                      e.stopPropagation()
                      e.preventDefault()
                    }
                    return (
                      <g key={idx}>
                        <g
                          className="ref-handle ref-handle--side"
                          data-testid={`side-handle-${idx}`}
                          onPointerDown={(e) => startOutlineDrag(e, 'side', idx)}
                          onClick={stop}
                        >
                          <circle className="ref-handle__hit" cx={mx} cy={my} r={hitPx * unitsPerPx} />
                          <rect x={mx - side / 2} y={my - side / 2} width={side} height={side} rx={side * 0.2} />
                        </g>
                        <g
                          className="ref-handle"
                          data-testid={`corner-handle-${idx}`}
                          onPointerDown={(e) => startOutlineDrag(e, 'corner', idx)}
                          onClick={stop}
                        >
                          <circle className="ref-handle__hit" cx={corner[0] * svgWidth} cy={corner[1] * svgHeight} r={hitPx * unitsPerPx} />
                          <circle cx={corner[0] * svgWidth} cy={corner[1] * svgHeight} r={Math.min(6, hitPx * 0.6) * unitsPerPx} />
                        </g>
                      </g>
                    )
                  })}
                </g>
              )}

              {/* Partial clicks during outline creation with sequence numbering badges */}
              {clicks.length > 0 && (
                <CornerClicks points={clicks} width={svgWidth} height={svgHeight} unitsPerPx={unitsPerPx} testId="partial-clicks" />
              )}

              {/* A custom crop's corners so far, clicked the same way as a new space's */}
              {cropping && cropPoints.length > 0 && (
                <CornerClicks
                  points={cropPoints}
                  width={svgWidth}
                  height={svgHeight}
                  unitsPerPx={unitsPerPx}
                  testId="crop-clicks"
                  closable={cropPoints.length >= 3}
                />
              )}

              {/* Handles for the crop being edited: a rectangle's corners and sides resize it, a custom
                  shape's corners reshape it, and either moves when dragged by its inside. */}
              {cropping && cropBox && cropPoints.length === 0 && (
                <g className="ref-handles ref-crop-handles" data-testid="crop-handles">
                  <path
                    className="ref-crop-handles__body"
                    d={cropPath(cropBox, svgWidth, svgHeight)}
                    onPointerDown={(e) => startCropEdit(e, (from, start, at) => moveCrop(from, [at[0] - start[0], at[1] - start[1]]))}
                    onClick={(e) => e.stopPropagation()}
                  />
                  {cropShape === 'rectangle'
                    ? CROP_HANDLES.map((h) => {
                        const x = h.includes('w') ? cropBox.x : h.includes('e') ? cropBox.x + cropBox.w : cropBox.x + cropBox.w / 2
                        const y = h.includes('n') ? cropBox.y : h.includes('s') ? cropBox.y + cropBox.h : cropBox.y + cropBox.h / 2
                        const side = 9 * unitsPerPx
                        return (
                          <g
                            key={h}
                            className={`ref-handle ref-crop-handle--${h}`}
                            data-testid={`crop-handle-${h}`}
                            onPointerDown={(e) => startCropEdit(e, (from, _start, at) => resizeCrop(from, h, at))}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <circle className="ref-handle__hit" cx={x * svgWidth} cy={y * svgHeight} r={14 * unitsPerPx} />
                            {h.length === 2 ? (
                              <circle cx={x * svgWidth} cy={y * svgHeight} r={6 * unitsPerPx} />
                            ) : (
                              <rect x={x * svgWidth - side / 2} y={y * svgHeight - side / 2} width={side} height={side} rx={side * 0.2} />
                            )}
                          </g>
                        )
                      })
                    : cropCorners(cropBox).map(([x, y], idx) => (
                        <g
                          key={idx}
                          className="ref-handle"
                          data-testid={`crop-corner-${idx}`}
                          onPointerDown={(e) => startCropEdit(e, (from, _start, at) => moveCropCorner(from, idx, at))}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <circle className="ref-handle__hit" cx={x * svgWidth} cy={y * svgHeight} r={14 * unitsPerPx} />
                          <circle cx={x * svgWidth} cy={y * svgHeight} r={6 * unitsPerPx} />
                        </g>
                      ))}
                </g>
              )}
            </svg>
            </div>
            <div className="photo-zoom" role="group" aria-label="Photo zoom">
              <button type="button" className="button button--sm" aria-label="Zoom photo out" onClick={() => zoomPhoto(1 / 1.5)} disabled={view.k <= 1}>
                −
              </button>
              <span className="photo-zoom__level">{Math.round(view.k * 100)}%</span>
              <button type="button" className="button button--sm" aria-label="Zoom photo in" onClick={() => zoomPhoto(1.5)} disabled={view.k >= 8}>
                +
              </button>
              <button type="button" className="button button--sm" onClick={() => setZoom({ viewId: currentViewId, k: 1, tx: 0, ty: 0 })} disabled={view.k === 1}>
                Fit
              </button>
            </div>
            {photoState === 'loading' && (
              <p className="photo-view__loading" role="status">
                Loading photo…
              </p>
            )}
            {photoState === 'error' && (
              <div className="photo-view__error" role="alert">
                <p>The reference photo did not load. Its link may have expired.</p>
                <button type="button" className="button button--primary button--sm" onClick={handleReloadPhoto}>
                  Reload photo
                </button>
              </div>
            )}
          </div>

          {/* Everything that changes while outlining sits under the photo, so the photo never
              moves between the corners an admin aims at. */}
          <div className="ref-panel__status">
            {/* Outlining prompt / actions banner with sequence progression and undo/fix controls */}
            {selectedSpace && !selectedSpace.retired && (
              <>
                {/* State A: In progress clicking 4 corners */}
                {clicks.length > 0 && (
                  <div className="notice ref-prompt" data-testid="outline-prompt" role="status">
                    <div className="ref-prompt__msg">
                      <span>Click the 4 corners of {selectedSpace.label} ({clicks.length} of 4)</span>
                      <span className="ref-prompt__hint">
                        · Press <strong>Backspace</strong> to undo · <strong>Esc</strong> to cancel
                      </span>
                    </div>
                    <div className="ref-prompt__actions">
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={handleUndoPoint}
                        title="Undo last placed corner (Backspace)"
                        data-testid="undo-corner-btn"
                      >
                        ↶ Undo point
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setClicks([])
                          if (selectedOutline) setIsDrawing(false)
                        }}
                        title="Cancel outlining (Esc)"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setClicks([])
                          setIsDrawing(false)
                          onSelectSpace(null)
                        }}
                        title="Done outlining; deselect space"
                        data-testid="done-drawing-btn"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}

                {/* State B: In drawing/redraw mode, waiting for 1st click */}
                {clicks.length === 0 && isDrawing && (
                  <div className="notice ref-prompt" data-testid="outline-prompt" role="status">
                    <div className="ref-prompt__msg">
                      <span>Click the 4 corners of {selectedSpace.label} (0 of 4)</span>
                      <span className="ref-prompt__hint">· or drag a box</span>
                      {selectedOutline && (
                        <span className="ref-prompt__hint">
                          · Redrawing outline · Existing outline will be replaced
                        </span>
                      )}
                    </div>
                    <div className="ref-prompt__actions">
                      {suggestion && (
                        <button
                          type="button"
                          className="button button--primary button--sm"
                          onClick={handleUseSuggestion}
                          title="Use the dashed outline projected from the schematic"
                          data-testid="use-suggestion-btn"
                        >
                          Use suggested outline
                        </button>
                      )}
                      {selectedOutline && (
                        <button
                          type="button"
                          className="button button--ghost button--sm"
                          onClick={() => setIsDrawing(false)}
                        >
                          Cancel redraw
                        </button>
                      )}
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setIsDrawing(false)
                          setClicks([])
                          onSelectSpace(null)
                        }}
                        title="Done outlining; deselect space"
                        data-testid="done-drawing-btn"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}

                {/* State C: Space has a proposed outline pending review */}
                {clicks.length === 0 && !isDrawing && isSelectedProposedPending && selectedOutline && (
                  <div className="notice notice--warn ref-prompt" data-testid="proposed-prompt" role="status">
                    <div className="ref-prompt__msg">
                      Proposed outline for <strong>{selectedSpace.label}</strong> in {currentViewpoint.viewId}{' '}
                      <span className="ref-prompt__hint">(Pending review)</span>
                    </div>
                    <div className="ref-prompt__actions">
                      <button
                        type="button"
                        className="button button--primary button--sm"
                        onClick={() => handleAcceptProposal(selectedSpace.spaceId)}
                        data-testid="accept-proposal-btn"
                      >
                        ✓ Accept proposal
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => handleRejectProposal(selectedSpace.spaceId)}
                        data-testid="reject-proposal-btn"
                      >
                        ✕ Reject
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setIsDrawing(true)
                          setClicks([])
                        }}
                      >
                        Redraw
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setIsDrawing(false)
                          setClicks([])
                          onSelectSpace(null)
                        }}
                        title="Done; deselect space"
                        data-testid="done-drawing-btn"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}

                {/* State D: Space has an accepted outline */}
                {clicks.length === 0 && !isDrawing && !isSelectedProposedPending && selectedOutline && (
                  <div className="notice notice--ok ref-prompt" data-testid="outline-prompt" role="status">
                    <div className="ref-prompt__msg">
                      <strong>{selectedSpace.label}</strong> outlined in {currentViewpoint.viewId}
                    </div>
                    <div className="ref-prompt__actions">
                      <label
                        className="schematic-check ref-sync"
                        title="On: moving this outline moves the space on the schematic, and the other way round. Off: each moves on its own, so you can line one up with the other. Only this space changes."
                      >
                        <input
                          type="checkbox"
                          checked={!selectedSpace.unsynced}
                          onChange={(e) => handleSync([selectedSpace.spaceId], e.target.checked)}
                          data-testid="photo-sync-toggle"
                        />
                        Sync with schematic
                      </label>
                      {grid && (
                        <button
                          type="button"
                          className="button button--ghost button--sm"
                          onClick={handleMatchToPhoto}
                          title="Move this space's schematic box into the cell its outline is in on this photo, and name it for that cell"
                          data-testid="match-photo-btn"
                        >
                          Match schematic to photo
                        </button>
                      )}
                      {nextUnmappedSpace && (
                        <button
                          type="button"
                          className="button button--primary button--sm"
                          onClick={() => onSelectSpace(nextUnmappedSpace.spaceId)}
                          title={`Outline next space: ${nextUnmappedSpace.label}`}
                        >
                          Next space: {nextUnmappedSpace.label} →
                        </button>
                      )}
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setIsDrawing(true)
                          setClicks([])
                        }}
                        title="Click 4 new points on the photo to redraw"
                      >
                        Redraw
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => handleRemoveSpaces([selectedSpace.spaceId])}
                        title="Remove the space from the lot: the map and every photo (a published space is retired)"
                      >
                        Remove space
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => handleDeleteOutline(selectedSpace.spaceId)}
                        title="Clear only this photo's outline; the space stays on the map"
                      >
                        Clear outline
                      </button>
                      <button
                        type="button"
                        className="button button--ghost button--sm"
                        onClick={() => {
                          setIsDrawing(false)
                          setClicks([])
                          onSelectSpace(null)
                        }}
                        title="Done; deselect space"
                        data-testid="done-drawing-btn"
                      >
                        Done
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}

            {!selectedSpace && clicks.length > 0 && (
              <div className="notice ref-prompt" data-testid="new-space-prompt" role="status">
                <div className="ref-prompt__msg">
                  <span>Click the 4 corners of the new space ({clicks.length} of 4)</span>
                  <span className="ref-prompt__hint">
                    · Press <strong>Backspace</strong> to undo · <strong>Esc</strong> to cancel
                  </span>
                </div>
                <div className="ref-prompt__actions">
                  <button type="button" className="button button--ghost button--sm" onClick={handleUndoPoint} aria-label="Undo point">
                    ↶ Undo point
                  </button>
                  <button type="button" className="button button--ghost button--sm" onClick={() => setClicks([])}>
                    Cancel
                  </button>
                </div>
              </div>
            )}

            {!selectedSpace && clicks.length === 0 && (
              <div className="notice ref-prompt" role="status">
                <span>
                  Select a space to outline it, or drag a box (or click 4 corners) on the photo to add a new space.
                </span>
                {nextUnmappedSpace && (
                  <button
                    type="button"
                    className="button button--primary button--sm"
                    onClick={() => onSelectSpace(nextUnmappedSpace.spaceId)}
                  >
                    Outline {nextUnmappedSpace.label} →
                  </button>
                )}
              </div>
            )}
            {notices}
          </div>

          {/* Counts summary matching SnapshotPhotoPage and LotMapPage */}
          <section className="summary" aria-label="Viewpoint summary">
            <ul className="summary__counts">
              <li>
                <strong>{draft.spaces.length}</strong> {draft.spaces.length === 1 ? 'space' : 'spaces'} total
              </li>
              <li>
                <span className="ref-dot ref-dot--outlined" aria-hidden="true" />
                <strong>{outlinedCount}</strong> outlined in {currentViewpoint.viewId}
              </li>
              {proposedCount > 0 && (
                <li>
                  <span className="ref-dot ref-dot--proposed" aria-hidden="true" />
                  <strong>{proposedCount}</strong> proposed
                </li>
              )}
              {missingCount > 0 && (
                <li>
                  <span className="ref-dot ref-dot--missing" aria-hidden="true" />
                  <strong>{missingCount}</strong> unmapped
                </li>
              )}
            </ul>
          </section>

          {/* Legend matching SnapshotPhotoPage and LotMapPage */}
          <section className="legend" aria-label="Legend">
            <h2>Legend</h2>
            <ul>
              <li>
                <span className="legend-swatch ref-swatch ref-swatch--selected" aria-hidden="true" />
                Selected
              </li>
              <li>
                <span className="legend-swatch ref-swatch ref-swatch--outlined" aria-hidden="true" />
                Outlined
              </li>
              <li>
                <span className="legend-swatch ref-swatch ref-swatch--proposed" aria-hidden="true" />
                Proposed
              </li>
              <li>
                <span className="legend-swatch ref-swatch ref-swatch--retired" aria-hidden="true" />
                Retired
              </li>
            </ul>
            <p className="hint">
              Select a space from the table or photo to outline it. Drag a box or click 4 corners on empty photo to add a
              space: it appears in the schematic where the photo says it is. Press <strong>Backspace</strong> to undo a
              point. Drag handles to fine-tune.
            </p>
          </section>

          <ProposalReview
            draft={draft}
            view={currentViewpoint}
            selectedSpaceId={selectedSpaceId}
            onSelectSpace={onSelectSpace}
            onHoverSpace={onHoverSpace}
            onAccept={handleAcceptProposals}
            onReject={handleRejectProposals}
          />

          {/* Spaces Table matching project tables */}
          <section className="ref-spaces" aria-label="Spaces">
            <div className="ref-spaces__head">
              <h2>Spaces</h2>
              <span className="hint">Click a space row or click on the photo</span>
            </div>
            <div className="ref-spaces__wrap">
              <table className="ref-spaces__table">
                <thead>
                  <tr>
                    <th scope="col">Space</th>
                    <th scope="col">Type</th>
                    <th scope="col">Views</th>
                    <th scope="col">In this view</th>
                    <th scope="col" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {sortedSpaces.map((space) => {
                    const count = draft.viewpoints.filter((v) => v.outlines[space.spaceId]).length
                    const isSelected = selectedSpaceId === space.spaceId
                    const isHovered = hoveredSpaceId === space.spaceId
                    const outlinedInThisView = Boolean(currentViewpoint.outlines[space.spaceId])
                    const review = currentViewpoint.outlineReview?.[space.spaceId]
                    const isProposed = review?.status === 'pending'

                    return (
                      <tr
                        key={space.spaceId}
                        data-testid={`space-item-${space.spaceId}`}
                        className={`${isSelected || selectedSpaceIds.has(space.spaceId) ? 'is-selected' : ''} ${isHovered ? 'is-hovered' : ''}`}
                        onClick={(e) => pickSpace(space.spaceId, e.shiftKey)}
                        onPointerEnter={() => onHoverSpace(space.spaceId)}
                        onPointerLeave={() => onHoverSpace(null)}
                      >
                        <td>
                          <strong>{space.label}</strong>
                          {space.retired && <span className="muted"> (Retired)</span>}
                        </td>
                        <td>
                          <span className="muted">{space.type}</span>
                        </td>
                        <td>
                          {space.label}: {count} {count === 1 ? 'view' : 'views'}
                        </td>
                        <td>
                          {space.retired ? (
                            <span className="closure-status closure-status--ended">Retired</span>
                          ) : isProposed ? (
                            <span className="closure-status closure-status--scheduled">Proposed</span>
                          ) : outlinedInThisView ? (
                            <span className="closure-status closure-status--active">Outlined</span>
                          ) : (
                            <span className="closure-status closure-status--none">Not outlined</span>
                          )}
                        </td>
                        <td>
                          <div className="ref-table-actions">
                            {isProposed && (
                              <>
                                <button
                                  type="button"
                                  className="button button--primary button--sm"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleAcceptProposal(space.spaceId)
                                  }}
                                  aria-label={`Accept proposal for ${space.label}`}
                                  title={`Accept proposed outline for ${space.label}`}
                                >
                                  Accept
                                </button>
                                <button
                                  type="button"
                                  className="button button--ghost button--sm"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    handleRejectProposal(space.spaceId)
                                  }}
                                  aria-label={`Reject proposal for ${space.label}`}
                                  title={`Reject proposed outline for ${space.label}`}
                                >
                                  Reject
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className={`button button--sm ${isSelected ? 'button--primary' : 'button--ghost'}`}
                              aria-label={`${isSelected ? 'Selected outline for space' : 'Select outline for space'} ${space.label}`}
                              onClick={(e) => {
                                e.stopPropagation()
                                onSelectSpace(space.spaceId)
                              }}
                            >
                              {isSelected ? 'Selected' : 'Select'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </section>
  )
}
