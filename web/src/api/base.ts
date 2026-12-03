/** Base URL for API calls. Dev: the Vite proxy at /api. Phase 2: VITE_API_BASE. */
export const API_BASE: string =
  import.meta.env.VITE_API_BASE ?? `${import.meta.env.BASE_URL.replace(/\/$/, '')}/api`

/** Prefix same-origin object URLs with the app base when Vite runs under a proxy. */
export function resolveObjectUrl(url: string | null | undefined): string {
  if (!url) return ''
  if (url.startsWith('/api/') || url.startsWith('/_test/')) {
    const base = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '')
    return `${base}${url}`
  }
  return url
}
