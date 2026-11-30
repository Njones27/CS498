import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { useAdminLot } from '../admin/AdminLotContext'
import {
  loadNewLotPage,
  loadOverridesPage,
  loadSnapshotsPage,
  loadUploadPage,
  prefetchAdminChunks,
} from '../admin/adminRoutes'
import { Main } from '../components/Main'
import { MapLink } from '../mapping/MapLink'

const prefetch = (loader: () => Promise<unknown>) => () => {
  void loader().catch(() => {})
}

export function AdminHomePage() {
  const { lotId, lots } = useAdminLot()
  const lot = lots?.find((l) => l.lotId === lotId)

  useEffect(() => {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => prefetchAdminChunks())
      return () => window.cancelIdleCallback(id)
    }
    const timer = window.setTimeout(() => prefetchAdminChunks(), 200)
    return () => window.clearTimeout(timer)
  }, [])

  return (
    <Main className="page page--narrow">
      <h1>Admin</h1>
      {lot && (
        <p className="hint">
          Working on <strong>{lot.name}</strong>
          {!lot.published && ' (not published yet)'}. Switch lots with the picker at the top.
        </p>
      )}
      <ul className="admin-links" role="list">
        <li>
          <Link
            to="/admin/upload"
            className="admin-link"
            onMouseEnter={prefetch(loadUploadPage)}
            onFocus={prefetch(loadUploadPage)}
          >
            Upload
          </Link>
        </li>
        <li>
          <Link
            to="/admin/snapshots"
            className="admin-link"
            onMouseEnter={prefetch(loadSnapshotsPage)}
            onFocus={prefetch(loadSnapshotsPage)}
          >
            Snapshots
          </Link>
        </li>
        <li>
          <Link
            to="/admin/overrides"
            className="admin-link"
            onMouseEnter={prefetch(loadOverridesPage)}
            onFocus={prefetch(loadOverridesPage)}
          >
            Set space state
          </Link>
        </li>
        <li>
          <MapLink />
        </li>
        <li>
          <Link
            to="/admin/lots/new"
            className="admin-link"
            onMouseEnter={prefetch(loadNewLotPage)}
            onFocus={prefetch(loadNewLotPage)}
          >
            New lot
          </Link>
        </li>
      </ul>
    </Main>
  )
}
