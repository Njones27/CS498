import { useCallback, useEffect, useState } from 'react'
import { errorMessage } from '../api/client'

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
    setLoading(true)
    load({ fresh: trigger.fresh })
      .then((d) => {
        if (cancelled) return
        setData(d)
        setFetchedAt(Date.now())
        setError(null)
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // `load` is intentionally keyed by `key` so callers can pass inline closures.
  }, [trigger.key, trigger.tick])

  useEffect(() => {
    if (!swPath || typeof navigator === 'undefined' || !navigator.serviceWorker) return
    const sw = navigator.serviceWorker
    const onMessage = (event: MessageEvent) => {
      const msg = event.data as { type?: string; pathname?: string; data?: T } | null
      if (msg?.type === 'SW_API_REVALIDATED' && msg.pathname?.endsWith(`/api${swPath}`)) {
        setData(msg.data as T)
        setFetchedAt(Date.now())
        setError(null)
      }
    }
    sw.addEventListener('message', onMessage)
    return () => sw.removeEventListener('message', onMessage)
  }, [swPath])

  const reload = useCallback(
    () => setTrigger((t) => ({ key: t.key, tick: t.tick + 1, fresh: true })),
    [],
  )
  return { data, error, loading, fetchedAt, reload }
}
