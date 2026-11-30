import { fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as adminRoutes from '../admin/adminRoutes'
import { ADMIN, mockFetch, renderApp } from '../test/helpers'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  sessionStorage.clear()
})

describe('admin home chunk prefetching', () => {
  it('prefetches admin chunks on idle and on link hover/focus without affecting driver pages', async () => {
    const idleSpy = vi.spyOn(adminRoutes, 'prefetchAdminChunks').mockImplementation(() => {})
    const uploadSpy = vi.spyOn(adminRoutes, 'loadUploadPage').mockResolvedValue({} as never)
    const mapSpy = vi.spyOn(adminRoutes, 'loadLotMappingPage').mockResolvedValue({} as never)

    mockFetch({
      'GET /lots': { body: [] },
      'GET /admin/lots': {
        body: [{ lotId: 'lot-a', name: 'Lot A', location: '', published: true }],
      },
    })

    // Driver home must never prefetch admin chunks.
    renderApp('/')
    await screen.findByText('No lots are published yet.')
    await new Promise((r) => setTimeout(r, 250))
    expect(idleSpy).not.toHaveBeenCalled()

    // Admin home schedules idle prefetch and prefetches on link hover/focus.
    renderApp('/admin', ADMIN)
    await screen.findByRole('heading', { name: 'Admin' })
    await vi.waitFor(() => expect(idleSpy).toHaveBeenCalledTimes(1))

    fireEvent.mouseEnter(screen.getByRole('link', { name: 'Upload' }))
    expect(uploadSpy).toHaveBeenCalledTimes(1)

    const mapLink = await screen.findByRole('link', { name: 'Map' })
    fireEvent.focus(mapLink)
    expect(mapSpy).toHaveBeenCalledTimes(1)
  })
})
