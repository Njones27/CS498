/** Named dynamic loaders shared between React.lazy routes and AdminHomePage prefetching. */
export const loadLotMappingPage = () => import('../mapping/LotMappingPage')
export const loadVersionsPage = () => import('../mapping/VersionsPage')
export const loadNewLotPage = () => import('../pages/NewLotPage')
export const loadOverridesPage = () => import('../pages/OverridesPage')
export const loadSnapshotPhotoPage = () => import('../pages/SnapshotPhotoPage')
export const loadSnapshotsPage = () => import('../pages/SnapshotsPage')
export const loadUploadPage = () => import('../pages/UploadPage')

export function prefetchAdminChunks(): void {
  void loadLotMappingPage().catch(() => {})
  void loadSnapshotsPage().catch(() => {})
  void loadUploadPage().catch(() => {})
}
