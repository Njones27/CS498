import { Component, Suspense, type ReactNode } from 'react'
import { Link, Outlet, useLocation } from 'react-router-dom'
import { AdminLotProvider, useAdminLot } from '../admin/AdminLotContext'
import { LotPicker } from '../admin/LotPicker'
import { useAuth } from '../auth/AuthContext'
import { Main } from './Main'
import { ThemeToggle } from './ThemeToggle'
import { Dock } from './lab/Dock'
import { TraceLoader } from './lab/TraceLoader'

interface ChunkErrorBoundaryProps {
  children: ReactNode
}

interface ChunkErrorBoundaryState {
  hasError: boolean
}

export class ChunkErrorBoundary extends Component<ChunkErrorBoundaryProps, ChunkErrorBoundaryState> {
  override state: ChunkErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ChunkErrorBoundaryState {
    return { hasError: true }
  }

  override render() {
    if (this.state.hasError) {
      return (
        <Main>
          <p className="notice notice--error" role="alert">
            Something went wrong loading this page.{' '}
            <button
              type="button"
              className="button button--ghost"
              onClick={() => window.location.reload()}
            >
              Reload the page
            </button>
          </p>
        </Main>
      )
    }
    return this.props.children
  }
}

export function AppShell() {
  return (
    <AdminLotProvider>
      <Shell />
    </AdminLotProvider>
  )
}

function Shell() {
  const { session, isAdmin, signOut } = useAuth()
  const { generation } = useAdminLot()
  const location = useLocation()
  return (
    <>
      <a href="#main-content" className="skip-link">
        Skip to main content
      </a>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="Campus Parking Availability - Home">
          <span className="brand__mark">Parking</span>
          <span className="lab-pill">{isAdmin && location.pathname.startsWith('/admin') ? 'Admin' : 'Availability'}</span>
        </Link>
        <div className="topbar__end">
          {session && (
            <nav className="topbar__nav" aria-label="Account">
              {isAdmin && <LotPicker />}
              <span className="topbar__email">{session.email}</span>
              <button type="button" className="button button--ghost" onClick={signOut}>
                Sign out
              </button>
            </nav>
          )}
          <ThemeToggle />
        </div>
      </header>
      {/* Switching lots in the picker remounts the page, so pages that read the lot once reload. */}
      <ChunkErrorBoundary key={`${location.pathname}:${generation}`}>
        <Suspense
          fallback={
            <Main>
              <p className="muted">
                <TraceLoader />
                Loading…
              </p>
            </Main>
          }
        >
          <Outlet key={generation} />
        </Suspense>
      </ChunkErrorBoundary>
      <Dock />
    </>
  )
}
