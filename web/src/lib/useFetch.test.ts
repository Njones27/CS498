import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deferred } from '../test/helpers'
import { useFetch } from './useFetch'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useFetch', () => {
  it("drops the previous key's data as soon as the key changes", async () => {
    const a = deferred<string>()
    const b = deferred<string>()
    const loaders: Record<string, Promise<string>> = { a: a.promise, b: b.promise }
    const { result, rerender } = renderHook(({ k }) => useFetch(() => loaders[k], k), { initialProps: { k: 'a' } })

    await act(async () => a.resolve('lot A'))
    expect(result.current.data).toBe('lot A')

    rerender({ k: 'b' })
    expect(result.current.data).toBeNull()
    expect(result.current.loading).toBe(true)

    await act(async () => b.resolve('lot B'))
    expect(result.current.data).toBe('lot B')
  })

  it('keeps the current data while reloading the same key', async () => {
    let n = 0
    const { result } = renderHook(() => useFetch(() => Promise.resolve(++n), 'k'))
    await act(async () => {})
    expect(result.current.data).toBe(1)
    act(() => result.current.reload())
    expect(result.current.data).toBe(1)
    await act(async () => {})
    expect(result.current.data).toBe(2)
  })

  it('passes fresh=false on initial load and key change, and fresh=true on reload()', async () => {
    const calls: Array<{ key: string; fresh: boolean | undefined }> = []
    const { result, rerender } = renderHook(
      ({ k }) =>
        useFetch((opts) => {
          calls.push({ key: k, fresh: opts?.fresh })
          return Promise.resolve(k)
        }, k),
      { initialProps: { k: 'a' } },
    )
    await act(async () => {})
    act(() => result.current.reload())
    await act(async () => {})
    rerender({ k: 'b' })
    await act(async () => {})
    expect(calls).toEqual([
      { key: 'a', fresh: false },
      { key: 'a', fresh: true },
      { key: 'b', fresh: false },
    ])
  })

  it('updates data when the service worker broadcasts SW_API_REVALIDATED for swPath', async () => {
    const sw = new EventTarget()
    vi.stubGlobal('navigator', { ...navigator, serviceWorker: sw })

    const { result } = renderHook(() => useFetch(() => Promise.resolve('cached'), 'lots', '/lots'))
    await act(async () => {})
    expect(result.current.data).toBe('cached')

    // Unrelated path is ignored
    act(() => {
      sw.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'SW_API_REVALIDATED', pathname: '/api/lots/other/status', data: 'ignored' },
        }),
      )
    })
    expect(result.current.data).toBe('cached')

    // Matching path updates data in place
    act(() => {
      sw.dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'SW_API_REVALIDATED', pathname: '/api/lots', data: 'fresh' },
        }),
      )
    })
    expect(result.current.data).toBe('fresh')
  })

  it('clears cached status on a revalidated 404 even if the initial read resolves later', async () => {
    const sw = new EventTarget()
    vi.stubGlobal('navigator', { ...navigator, serviceWorker: sw })
    const initial = deferred<string>()
    const { result } = renderHook(() => useFetch(() => initial.promise, 'status', '/lots/lot-a/status'))

    act(() => {
      sw.dispatchEvent(new MessageEvent('message', {
        data: {
          type: 'SW_API_REVALIDATED',
          pathname: '/api/lots/lot-a/status',
          status: 404,
          data: { message: 'Lot not published' },
        },
      }))
    })
    await act(async () => initial.resolve('cached'))
    expect(result.current.data).toBeNull()
    expect(result.current.error).toBe('Lot not published')
  })

  it('preserves an explicit refresh when a background message arrives afterward', async () => {
    const sw = new EventTarget()
    vi.stubGlobal('navigator', { ...navigator, serviceWorker: sw })
    const { result } = renderHook(() =>
      useFetch((opts) => Promise.resolve(opts?.fresh ? 'refreshed' : 'cached'), 'lots', '/lots'),
    )
    await act(async () => result.current.reload())

    act(() => {
      sw.dispatchEvent(new MessageEvent('message', {
        data: { type: 'SW_API_REVALIDATED', pathname: '/api/lots', status: 200, data: 'older' },
      }))
    })
    expect(result.current.data).toBe('refreshed')
  })
})
