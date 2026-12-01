import { useCallback, useEffect, useState } from 'react'
import { ApiError, errorMessage } from '../api/client'

export interface FetchOptions {
  /** True when triggered by reload(), so callers can bypass caches (e.g. X-Fresh: 1). */
  fresh: boolean
}

export interface FetchState<T> {
  data: T | null
  error: string | null
  loading: boolean
  fetchedAt: number
  reload: () => void
}

/** Load data with an async function; re-runs (from empty) when `key` changes, or on reload(). */
export function useFetch<T>(
  load: (options?: FetchOptions) => Promise<T>,
  key: string,
  swPath?: string,
): FetchState<T> {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [fetchedAt, setFetchedAt] = useState(() => Date.now())
  const [trigger, setTrigger] = useState({ key, tick: 0, fresh: false })

  // A new key means a different resource: drop the previous one's data during render so no
  // frame ever pairs it with the new key. reload() keeps the current data while refetching.
  if (trigger.key !== key) {
    setTrigger({ key, tick: 0, fresh: false })
    setData(null)
    setError(null)
    setLoading(true)
  }

  useEffect(() => {
    let cancelled = false
    let revalidated = false
    const sw = swPath && !trigger.fresh ? navigator.serviceWorker : undefined
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as {
        type?: string
        pathname?: string
        status?: number
        data?: T | { message?: string } | null
      } | null
      if (msg?.type !== 'SW_API_REVALIDATED' || !msg.pathname?.endsWith(`/api${swPath}`)) return
      revalidated = true
      if (msg.status === 404) {
        setData(null)
        setError((msg.data as { message?: string } | null)?.message ?? 'Lot not found')
        return
      }
      setData(msg.data as T)
      setFetchedAt(Date.now())
      setError(null)
    }
    sw?.addEventListener('message', onMessage)
    setLoading(true)
    load({ fresh: trigger.fresh })
      .then((d) => {
        if (cancelled || revalidated) return
        setData(d)
        setFetchedAt(Date.now())
        setError(null)
      })
      .catch((e: unknown) => {
        if (cancelled || revalidated) return
        if (swPath && e instanceof ApiError && e.status === 404) setData(null)
        setError(errorMessage(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
      sw?.removeEventListener('message', onMessage)
    }
    // `load` is intentionally keyed by `key` so callers can pass inline closures.
  }, [trigger, swPath])

  const reload = useCallback(
    () => setTrigger((t) => ({ key: t.key, tick: t.tick + 1, fresh: true })),
    [],
  )
  return { data, error, loading, fetchedAt, reload }
}
