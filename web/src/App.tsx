import { lazy } from 'react'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom'
import {
  loadLotMappingPage,
  loadNewLotPage,
  loadOverridesPage,
  loadSnapshotPhotoPage,
  loadSnapshotsPage,
  loadUploadPage,
  loadVersionsPage,
} from './admin/adminRoutes'
import { AuthProvider } from './auth/AuthContext'
import { RequireAdmin } from './auth/RequireAdmin'
import { AppShell } from './components/AppShell'
import { Main } from './components/Main'
import { AdminHomePage } from './pages/AdminHomePage'
import { LotListPage } from './pages/LotListPage'
import { LotMapPage } from './pages/LotMapPage'
import { SignInPage } from './pages/SignInPage'

const LotMappingPage = lazy(() => loadLotMappingPage().then((m) => ({ default: m.LotMappingPage })))
const VersionsPage = lazy(() => loadVersionsPage().then((m) => ({ default: m.VersionsPage })))
const NewLotPage = lazy(() => loadNewLotPage().then((m) => ({ default: m.NewLotPage })))
const OverridesPage = lazy(() => loadOverridesPage().then((m) => ({ default: m.OverridesPage })))
const SnapshotPhotoPage = lazy(() =>
  loadSnapshotPhotoPage().then((m) => ({ default: m.SnapshotPhotoPage })),
)
const SnapshotsPage = lazy(() => loadSnapshotsPage().then((m) => ({ default: m.SnapshotsPage })))
const UploadPage = lazy(() => loadUploadPage().then((m) => ({ default: m.UploadPage })))

/** Route table; split out so tests can mount it inside a MemoryRouter. */
export function AppRoutes() {
  return (
    <AuthProvider>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="/" element={<LotListPage />} />
          <Route path="/lots/:lotId" element={<LotMapPage />} />
          <Route path="/signin" element={<SignInPage />} />
          <Route path="/admin" element={<RequireAdmin><AdminHomePage /></RequireAdmin>} />
          <Route path="/admin/upload" element={<RequireAdmin><UploadPage /></RequireAdmin>} />
          <Route path="/admin/snapshots" element={<RequireAdmin><SnapshotsPage /></RequireAdmin>} />
          <Route path="/admin/snapshots/:imageId/photo" element={<RequireAdmin><SnapshotPhotoPage /></RequireAdmin>} />
          {/* Closures moved into Set space state; keep old links and bookmarks working. */}
          <Route path="/admin/closures" element={<Navigate to="/admin/overrides" replace />} />
          <Route path="/admin/overrides" element={<RequireAdmin><OverridesPage /></RequireAdmin>} />
          <Route path="/admin/lots/new" element={<RequireAdmin><NewLotPage /></RequireAdmin>} />
          <Route path="/admin/lots/:lotId/map" element={<RequireAdmin><LotMappingPage /></RequireAdmin>} />
          <Route path="/admin/lots/:lotId/versions" element={<RequireAdmin><VersionsPage /></RequireAdmin>} />
          <Route path="*" element={<Main><h1>Page not found</h1></Main>} />
        </Route>
      </Routes>
    </AuthProvider>
  )
}

export default function App() {
  return (
    <BrowserRouter basename={import.meta.env.BASE_URL}>
      <AppRoutes />
    </BrowserRouter>
  )
}
