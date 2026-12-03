import { resolveObjectUrl } from '../api/base'
import { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useAdminLot } from '../admin/AdminLotContext'
import { api } from '../api/client'
import type { CarBoxOut, LotDetail, ObservationOut, SnapshotDetail, SpaceState } from '../api/schemas'
import { Main } from '../components/Main'
import { StateIconSvg } from '../components/StateIcon'
import { carBoxes, carCount } from '../lib/detections'
import { dateTime } from '../lib/relativeTime'
import { STATE_ORDER, visualFor } from '../lib/status'
import { useFetch } from '../lib/useFetch'

/** How often an unfinished job is re-fetched. */
export const POLL_MS = 3000

/** The states an observation can have (closures are applied later, on the status view). */
const PHOTO_STATES = STATE_ORDER.filter((s) => s !== 'CLOSED')

interface Size {
  w: number
  h: number
}

/** Space id -> label, so outlines read "C-07" rather than an id like sp_k3x9q2m1. */
type Labels = Map<string, string>
const NO_LABELS: Labels = new Map()
const nameOf = (labels: Labels, spaceId: string) => labels.get(spaceId) ?? spaceId

/** Admin check of one processed photo: aligned outlines and car boxes drawn on the upload. */
export function SnapshotPhotoPage() {
  const { imageId = '' } = useParams()
  // Keyed so every piece of per-photo state (size, load failure, kept URL) starts fresh.
  return <SnapshotPhoto key={imageId} imageId={imageId} />
}

function SnapshotPhoto({ imageId }: { imageId: string }) {
  const path = `/admin/snapshots/${encodeURIComponent(imageId)}`
  const snap = useFetch(() => api.get<SnapshotDetail>(path), path)
  const [showOutlines, setShowOutlines] = useState(true)
  const [size, setSize] = useState<Size | null>(null)
  const [photoFailed, setPhotoFailed] = useState(false)
  // Keep the first photo URL: a presigned URL changes on every poll and would reload the image.
  const [photoUrl, setPhotoUrl] = useState<string | null>(null)
  const data = snap.data
  if (data?.photoUrl && !photoUrl) setPhotoUrl(data.photoUrl)
  // The header picker shows the photo's lot, like a page with the lot in its URL.
  const { setLotId } = useAdminLot()
  const photoLot = data?.lotId
  useEffect(() => {
    if (photoLot) setLotId(photoLot)
  }, [photoLot, setLotId])
  // Labels from the lot's live layout: space ids never change, so they name the spaces of older photos too.
  const lot = useFetch<LotDetail | null>(
    () => (photoLot ? api.get<LotDetail>(`/lots/${encodeURIComponent(photoLot)}`).catch(() => null) : Promise.resolve(null)),
    `snapshot-photo-lot:${photoLot ?? ''}`,
  )
  const labels = useMemo<Labels>(
    () => (lot.data ? new Map(lot.data.layout.spaces.map((sp) => [sp.spaceId, sp.label])) : NO_LABELS),
    [lot.data],
  )

  const pending = !!data && !data.finished && data.jobStatus !== 'EXPIRED'
  const { loading, reload } = snap
  useEffect(() => {
    if (!pending || loading) return
    const timer = setTimeout(reload, POLL_MS)
    return () => clearTimeout(timer)
  }, [pending, loading, reload])

  const complete = data?.jobStatus === 'COMPLETE'
  const available = !!photoUrl && data?.jobStatus !== 'EXPIRED' && !photoFailed
  // Prefer the original pixel dimensions from the API so overlays align when photoUrl points to a
  // smaller display copy; older snapshots without stored dimensions fall back to naturalWidth/Height.
  const overlaySize: Size | null =
    data?.width != null && data?.height != null && data.width > 0 && data.height > 0
      ? { w: data.width, h: data.height }
      : size
  const photoAspectRatio =
    data?.width != null && data?.height != null && data.width > 0 && data.height > 0
      ? `${data.width} / ${data.height}`
      : undefined
  // While a job is still running the photo may simply not be there yet; only a finished (or
  // expired) job without a usable photo is reported as missing.
  const settled = !!data && (data.finished || data.jobStatus === 'EXPIRED')

  return (
    <Main>
      <Link to="/admin" className="back-link">
        ← Admin
      </Link>
      <h1>
        {data ? `Photo: ${data.lotId} / ${data.viewId}, captured ${dateTime(data.captureTime)}` : 'Photo'}
      </h1>
      {snap.error && (
        <p className="notice notice--error" role="alert">
          {snap.error}
        </p>
      )}
      {!data && snap.loading && <p>Loading…</p>}
      {pending && data && (
        <p className="notice" role="status">
          {data.jobStatus === 'UPLOAD_PENDING' ? 'Waiting for the upload to complete…' : 'Processing…'}
        </p>
      )}
      {data?.jobStatus === 'FAILED' && data.finished && (
        <p className="notice notice--error" role="alert">
          Processing failed: {data.error ?? 'unknown error'}
        </p>
      )}
      {data && complete && <Counts observations={data.observations} boxes={carBoxes(data.detections)} />}
      {data && complete && (
        <div className="photo-toggles" role="group" aria-label="Layers">
          <label>
            <input type="checkbox" checked={showOutlines} onChange={(e) => setShowOutlines(e.target.checked)} />
            Outlines
          </label>
        </div>
      )}
      {settled && !available && (
        <p className="notice notice--warn" role="status">
          Photo not available
        </p>
      )}
      {data && available && (
        <div className="photo-view" style={photoAspectRatio ? { aspectRatio: photoAspectRatio } : undefined}>
          <img
            src={resolveObjectUrl(photoUrl)}
            alt={`Uploaded photo of ${data.lotId} / ${data.viewId}`}
            className="photo-view__img"
            loading="lazy"
            decoding="async"
            onLoad={(e) => setSize({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
            onError={() => setPhotoFailed(true)}
          />
          {complete && overlaySize && overlaySize.w > 0 && overlaySize.h > 0 && (
            <Overlay
              size={overlaySize}
              observations={showOutlines ? data.observations : []}
              boxes={carBoxes(data.detections)}
              labels={labels}
            />
          )}
        </div>
      )}
      {data && complete && <Legend />}
      {data && complete && <SpacesTable observations={data.observations} labels={labels} />}
      {data?.modelVersion && <p className="hint photo-model">Model: {data.modelVersion}</p>}
    </Main>
  )
}

function Overlay({ size, observations, boxes, labels }: { size: Size; observations: ObservationOut[]; boxes: CarBoxOut[]; labels: Labels }) {
  const { w, h } = size
  const font = Math.max(10, w * 0.011)
  const halo = font * 0.18
  return (
    <svg
      className="photo-view__overlay"
      viewBox={`0 0 ${w} ${h}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`${observations.length} outlines, ${boxes.length} cars`}
      data-testid="photo-overlay"
    >
      <g className="photo-outlines">
        {observations.map((o) => {
          if (!o.polygon || o.polygon.length === 0) return null
          const v = visualFor(o.state)
          const points = o.polygon.map(([x, y]) => `${x * w},${y * h}`).join(' ')
          const [lx, ly] = o.polygon[0]
          return (
            <g key={o.spaceId} className={`photo-space ${v.className}`} data-testid={`outline-${o.spaceId}`} data-state={o.state}>
              <title>{describe(o, labels)}</title>
              <polygon points={points} className="photo-space__line" vectorEffect="non-scaling-stroke" />
              {/* Occupied draws a second, thin inner line: a double line that reads without colour. */}
              <polygon points={points} className="photo-space__inner" vectorEffect="non-scaling-stroke" />
              <text x={lx * w} y={ly * h - halo} fontSize={font} strokeWidth={halo} className="photo-label">
                {nameOf(labels, o.spaceId)}
              </text>
            </g>
          )
        })}
      </g>
      <g className="photo-boxes">
        {boxes.map((b, i) => {
          const [x1, y1, x2, y2] = b.box
          const top = y1 * h
          return (
            <g
              key={i}
              className="photo-box photo-box--car"
              data-testid="detection-box"
              data-class={b.clsName}
            >
              <title>{`${b.clsName} ${b.conf.toFixed(2)}`}</title>
              <rect
                x={x1 * w}
                y={top}
                width={Math.max(0, (x2 - x1) * w)}
                height={Math.max(0, (y2 - y1) * h)}
                className="photo-box__rect"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          )
        })}
      </g>
    </svg>
  )
}

const num = (v: number | null) => (v === null ? 'n/a' : v.toFixed(2))

/** The per-space numbers as text, so they are not hover-only (keyboard and screen readers). */
function SpacesTable({ observations, labels }: { observations: ObservationOut[]; labels: Labels }) {
  return (
    <details className="photo-spaces">
      <summary>Spaces ({observations.length})</summary>
      <div className="photo-spaces__wrap">
        <table className="photo-spaces__table">
          <thead>
            <tr>
              <th scope="col">Space</th>
              <th scope="col">State</th>
              <th scope="col">ACPDS score</th>
              <th scope="col">Car overlap</th>
              <th scope="col">In frame</th>
            </tr>
          </thead>
          <tbody>
            {observations.map((o) => (
              <tr key={o.spaceId}>
                <th scope="row">{nameOf(labels, o.spaceId)}</th>
                <td>{visualFor(o.state).label}</td>
                <td>{num(o.acpdsScore)}</td>
                <td>{num(o.carOverlap)}</td>
                <td>{o.inFrame ? 'Yes' : 'No'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  )
}

function describe(o: ObservationOut, labels: Labels): string {
  return [
    `${nameOf(labels, o.spaceId)}: ${visualFor(o.state).label}`,
    `ACPDS ${num(o.acpdsScore)}`,
    `car overlap ${num(o.carOverlap)}`,
    o.inFrame ? 'in frame' : 'partly out of frame',
  ].join(', ')
}

function Counts({ observations, boxes }: { observations: ObservationOut[]; boxes: CarBoxOut[] }) {
  const count = (s: SpaceState) => observations.filter((o) => o.state === s).length
  return (
    <section className="summary" aria-label="Counts">
      <ul className="summary__counts">
        {PHOTO_STATES.map((s) => {
          const v = visualFor(s)
          return (
            <li key={s}>
              <StateIconSvg icon={v.icon} className={v.className} />
              <span>
                {count(s)} {v.label}
              </span>
            </li>
          )
        })}
        <li>
          <BoxSwatch />
          <span>YOLO: {carCount(boxes)}</span>
        </li>
      </ul>
    </section>
  )
}

function Legend() {
  return (
    <section className="legend" aria-label="Legend">
      <h2>Legend</h2>
      <ul>
        {PHOTO_STATES.map((s) => {
          const v = visualFor(s)
          return (
            <li key={s}>
              <StateIconSvg icon={v.icon} className={v.className} />
              {v.label}
            </li>
          )
        })}
        <li>
          <BoxSwatch />
          Car box
        </li>
      </ul>
      <p className="hint">
        Outlines differ by line as well as colour: solid is free, double is occupied, dotted is unknown. Cars YOLO found
        are dashed boxes (trucks and buses count as cars). Hover an outline for its scores
        or a box for its class and confidence.
      </p>
    </section>
  )
}

function BoxSwatch() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="22"
      height="22"
      aria-hidden="true"
      className="legend-swatch box-swatch photo-box--car"
    >
      <rect x="2" y="4" width="20" height="16" className="photo-box__rect" />
    </svg>
  )
}
