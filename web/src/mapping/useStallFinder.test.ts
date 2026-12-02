import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { deferred, mockFetch } from '../test/helpers'
import { POLL_MS, proposalsPath, useStallFinder } from './useStallFinder'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('starts a replacement photo run and ignores an in-flight poll of the previous run', async () => {
  vi.useFakeTimers()
  const path = proposalsPath('lot', 'view')
  const oldPoll = deferred<{ body: unknown }>()
  let posts = 0
  let polls = 0
  mockFetch({
    [`POST ${path}`]: () => ({ body: { runId: ++posts === 1 ? 'old' : 'new' } }),
    [`GET ${path}`]: () => ++polls === 1
      ? oldPoll.promise
      : { body: { runId: 'new', status: 'COMPLETE', stalls: [] } },
  })
  const onStalls = vi.fn()
  const { result } = renderHook(() => useStallFinder('lot', 'view', onStalls))

  await act(async () => result.current.find())
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS) })
  expect(polls).toBe(1)
  await act(async () => result.current.find(undefined, true))
  expect(posts).toBe(2)
  await act(async () => oldPoll.resolve({ body: { runId: 'old', status: 'COMPLETE', stalls: [{}] } }))
  expect(onStalls).not.toHaveBeenCalled()
  await act(async () => { await vi.advanceTimersByTimeAsync(POLL_MS) })
  expect(onStalls).toHaveBeenCalledExactlyOnceWith('view', [])
})
