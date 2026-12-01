import { Link } from 'react-router-dom'
import { api } from '../api/client'
import type { LotListItem } from '../api/schemas'
import { DynamicButton } from '../components/lab/DynamicButton'
import { ScrambleText } from '../components/lab/ScrambleText'
import { Main } from '../components/Main'
import { displayOpenPercent, fullnessFor, lastReadingPercent } from '../lib/fullness'
import { relativeTime } from '../lib/relativeTime'
import { useFetch } from '../lib/useFetch'

/** US-15: every lot with how full it is. Public; never asks to sign in. */
export function LotListPage() {
  const { data, error, loading, fetchedAt, reload } = useFetch(
    (opts) => api.get<LotListItem[]>('/lots', opts?.fresh ? { 'X-Fresh': '1' } : undefined),
    'lots',
    '/lots',
  )

  return (
    <Main>
      <div className="page__head">
        <h1>Parking lots</h1>
        <DynamicButton type="button" className="button" onClick={reload} disabled={loading}>
          {loading && data ? 'Refreshing…' : 'Refresh'}
        </DynamicButton>
      </div>
      {error && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
      {loading && !data && <p>Loading…</p>}
      {data && data.length === 0 && <p>No lots are published yet.</p>}
      <ul className="lot-list" role="list">
        {data?.map((lot) => <LotRow key={lot.lotId} lot={lot} now={fetchedAt} />)}
      </ul>
    </Main>
  )
}

function LotRow({ lot, now }: { lot: LotListItem; now: number }) {
  const { summary } = lot
  const recentPercent = displayOpenPercent(summary)
  const oldPercent = lastReadingPercent(summary)
  const openPercent = recentPercent ?? oldPercent
  const fullness = fullnessFor(openPercent)
  const hasData = openPercent !== null
  const pct = openPercent ?? 0
  // With no recent readings, the last ones still show, labeled with their age.
  const lastReading =
    oldPercent !== null && summary.lastObservedAt ? `Last reading ${relativeTime(summary.lastObservedAt)}` : null
  // When served from the SW cache, summary.isStale reflects when it was cached; recheck against now.
  const cachedIsOld =
    summary.lastObservedAt != null &&
    now - Date.parse(summary.lastObservedAt) > lot.staleAfterMinutes * 60_000
  const isStale = summary.isStale || cachedIsOld

  return (
    <li>
      <Link to={`/lots/${encodeURIComponent(lot.lotId)}`} className="lot-row" data-testid="lot-row">
        <div className="lot-row__top">
          <span className="lot-row__name">{lot.name}</span>
          <ScrambleText className="lot-row__count" text={`${summary.free}/${summary.total} open`} />
        </div>
        <div
          className={`bar bar--${fullness.level}${lastReading ? ' bar--old' : ''}`}
          role="meter"
          aria-label={`${lot.name} open spaces`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={hasData ? pct : undefined}
          aria-valuetext={
            hasData
              ? `${pct}% open, ${fullness.label}${lastReading ? `, ${lastReading.toLowerCase()}` : ''}`
              : 'no recent data'
          }
        >
          <div className="bar__fill" style={{ width: hasData ? `${pct}%` : '100%' }} />
        </div>
        <div className="lot-row__bottom">
          {hasData ? (
            <span>
              <strong>
                <ScrambleText text={`${pct}% open`} />
              </strong> · <span className={`level level--${fullness.level}`}>{fullness.label}</span>
            </span>
          ) : (
            <span className="muted">no recent data</span>
          )}
          {lastReading ? (
            <span className="stale-note">{lastReading}</span>
          ) : (
            isStale && <span className="stale-note">Some data out of date</span>
          )}
        </div>
      </Link>
    </li>
  )
}
