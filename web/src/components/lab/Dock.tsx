import { Link, matchPath, useLocation } from 'react-router-dom'
import { useAdminLot } from '../../admin/AdminLotContext'
import { useAuth } from '../../auth/AuthContext'

const ICONS = {
  lots: 'M228,128a12,12,0,0,1-12,12H40a12,12,0,0,1,0-24H216A12,12,0,0,1,228,128ZM40,76H216a12,12,0,0,0,0-24H40a12,12,0,0,0,0,24ZM216,180H40a12,12,0,0,0,0,24H216a12,12,0,0,0,0-24Z',
  admin:
    'M208,36H48A20,20,0,0,0,28,56v56c0,54.29,26.32,87.22,48.4,105.29,23.71,19.39,47.44,26,48.44,26.29a12.1,12.1,0,0,0,6.32,0c1-.28,24.73-6.9,48.44-26.29,22.08-18.07,48.4-51,48.4-105.29V56A20,20,0,0,0,208,36Zm-4,76c0,35.71-13.09,64.69-38.91,86.15A126.28,126.28,0,0,1,128,219.38a126.14,126.14,0,0,1-37.09-21.23C65.09,176.69,52,147.71,52,112V60H204Z',
  mapping:
    'M230.14,70.54,185.46,25.85a20,20,0,0,0-28.29,0L33.86,149.17A19.85,19.85,0,0,0,28,163.31V208a20,20,0,0,0,20,20H92.69a19.86,19.86,0,0,0,14.14-5.86L230.14,98.82a20,20,0,0,0,0-28.28ZM91,204H52V165l84-84,39,39ZM192,103,153,64l18.34-18.34,39,39Z',
  upload:
    'M228,144v64a20,20,0,0,1-20,20H48a20,20,0,0,1-20-20V144a12,12,0,0,1,24,0v60H204V144a12,12,0,0,1,24,0ZM96.49,80.49,116,61v83a12,12,0,0,0,24,0V61l19.51,19.52a12,12,0,1,0,17-17l-40-40a12,12,0,0,0-17,0l-40,40a12,12,0,1,0,17,17Z',
} as const

interface DockItem {
  to: string
  label: string
  icon: keyof typeof ICONS
  /** Route patterns that count as being on this item. */
  match: string[]
}

/** Lab dock: the page navigation, a dark pill pinned to the bottom of the screen. */
export function Dock() {
  const { session, isAdmin } = useAuth()
  const { lotId } = useAdminLot()
  const { pathname } = useLocation()

  const items: DockItem[] = [{ to: '/', label: 'Parking lots', icon: 'lots', match: ['/', '/lots/:lotId'] }]
  if (session) items.push({ to: '/admin', label: 'Admin', icon: 'admin', match: ['/admin'] })
  if (isAdmin) {
    items.push({ to: '/admin/upload', label: 'Upload photo', icon: 'upload', match: ['/admin/upload'] })
    if (lotId) {
      items.push({
        to: `/admin/lots/${encodeURIComponent(lotId)}/map`,
        label: 'Lot mapping',
        icon: 'mapping',
        match: ['/admin/lots/:lotId/map'],
      })
    }
  }

  return (
    <nav className="dock" aria-label="Pages">
      {items.map((item) => {
        const current = item.match.some((m) => matchPath(m, pathname))
        return (
          <Link
            key={item.to}
            to={item.to}
            className="dock__item"
            aria-label={item.label}
            aria-current={current ? 'page' : undefined}
          >
            <svg viewBox="0 0 256 256" fill="currentColor" aria-hidden="true" focusable="false">
              <path d={ICONS[item.icon]} />
            </svg>
            <span className="dock__tip" aria-hidden="true">
              {item.label}
            </span>
          </Link>
        )
      })}
    </nav>
  )
}
