import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { putFile } from '../lib/putFile'
import { mockFetch } from '../test/helpers'
import { rylanDraftFixture } from './fixtures/rylan'
import { PKLOT_CAR_STALLS } from './fixtures/pklotCars'
import { STRAY_EVIDENCE } from './proposals'
import { ReferencePhotoPanel } from './ReferencePhotoPanel'
import { cellRect, fitGrid } from './schematic/grid'
import type { DraftLayout, DraftSpace, Outline, ReferencePhotoPanelProps } from './types'

vi.mock('../lib/putFile', () => ({ putFile: vi.fn() }))

describe('ReferencePhotoPanel (US-08)', () => {
  beforeEach(() => {
    vi.mocked(putFile).mockResolvedValue()
    vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 500,
      height: 500,
      top: 0,
      left: 0,
      bottom: 500,
      right: 500,
      x: 0,
      y: 0,
      toJSON: () => {},
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function renderPanel(props: Partial<Parameters<typeof ReferencePhotoPanel>[0]> = {}) {
    const draft: DraftLayout = props.draft ?? structuredClone(rylanDraftFixture)
    const onChange = vi.fn<(next: DraftLayout) => void>()
    if (props.onChange) {
      onChange.mockImplementation(props.onChange)
    }
    const onViewChange = vi.fn<(viewId: string) => void>()
    if (props.onViewChange) {
      onViewChange.mockImplementation(props.onViewChange)
    }
    const onReferenceUploaded = vi.fn<ReferencePhotoPanelProps['onReferenceUploaded']>()
    if (props.onReferenceUploaded) {
      onReferenceUploaded.mockImplementation(props.onReferenceUploaded)
    }
    const onSelectSpace = vi.fn<(spaceId: string | null) => void>()
    if (props.onSelectSpace) {
      onSelectSpace.mockImplementation(props.onSelectSpace)
    }
    const onHoverSpace = vi.fn<(spaceId: string | null) => void>()
    if (props.onHoverSpace) {
      onHoverSpace.mockImplementation(props.onHoverSpace)
    }
    const onSave = vi.fn<() => Promise<DraftLayout | null>>().mockResolvedValue(draft)
    if (props.onSave) {
      onSave.mockImplementation(props.onSave)
    }

    const result = render(
      <ReferencePhotoPanel
        lotId="test-lot"
        draft={draft}
        viewId={props.viewId ?? 'V1'}
        onViewChange={onViewChange}
        onChange={onChange}
        onReferenceUploaded={onReferenceUploaded}
        issues={props.issues ?? []}
        selectedSpaceId={props.selectedSpaceId ?? null}
        onSelectSpace={onSelectSpace}
        hoveredSpaceId={props.hoveredSpaceId ?? null}
        onHoverSpace={onHoverSpace}
        onSave={onSave}
        grid={props.grid}
        snap={props.snap}
      />,
    )
    return {
      ...result,
      onChange,
      onViewChange,
      onReferenceUploaded,
      onSelectSpace,
      onHoverSpace,
      onSave,
      user: userEvent.setup(),
    }
  }

  // --- US-08 #1: Upload a Reference Photo -----------------------------------
  it('US-08 #1: uploads reference photo and completes flow', async () => {
    const onReferenceUploaded = vi.fn()
    const fetchMock = mockFetch({
      'POST /admin/lots/test-lot/views/V3/reference': {
        status: 201,
        body: { uploadUrl: '/api/_test/uploads/slot-1', expiresAt: '2099-01-01T00:00:00Z' },
      },
      'POST /admin/lots/test-lot/views/V3/reference/complete': {
        status: 200,
        body: {
          viewId: 'V3',
          referenceImage: { url: '/api/_test/objects/ref-v3.jpg', width: 1000, height: 750 },
        },
      },
    })

    const { user } = renderPanel({ viewId: 'V3', onReferenceUploaded })
    expect(screen.getByText(/Viewpoint V3 has no reference photo/)).toBeInTheDocument()

    const file = new File(['fake-jpg-content'], 'photo.jpg', { type: 'image/jpeg' })
    const input = screen.getByTestId('reference-file-input')
    await user.upload(input, file)

    await vi.waitFor(() => {
      expect(putFile).toHaveBeenCalled()
    })
    // The stored photo goes to the page, so it shows even if the refetch that follows fails.
    await vi.waitFor(() => {
      expect(onReferenceUploaded).toHaveBeenCalledWith({
        lotId: 'test-lot',
        viewId: 'V3',
        referenceImage: { url: '/api/_test/objects/ref-v3.jpg', width: 1000, height: 750 },
      })
    })
    // The server reads the photo's size from the file; the panel sends only the hash.
    const complete = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/reference/complete'))
    expect(Object.keys(JSON.parse(String(complete?.[1]?.body)))).toEqual(['sha256'])
  })

  it('US-08 #1: shows warning when replacing an existing reference photo', async () => {
    mockFetch({
      'POST /admin/lots/test-lot/views/V1/reference': {
        status: 201,
        body: { uploadUrl: '/api/_test/uploads/slot-replace', expiresAt: '2099-01-01T00:00:00Z' },
      },
      'POST /admin/lots/test-lot/views/V1/reference/complete': {
        status: 200,
        body: {
          viewId: 'V1',
          referenceImage: { url: '/api/_test/objects/ref-v1-new.jpg', width: 1000, height: 750 },
        },
      },
    })

    const { user } = renderPanel({ viewId: 'V1' })
    expect(screen.getByRole('button', { name: 'Replace photo' })).toBeInTheDocument()

    const file = new File(['new-photo-bytes'], 'new.jpg', { type: 'image/jpeg' })
    const input = screen.getByTestId('reference-file-input')
    await user.upload(input, file)

    expect(await screen.findByText('Check outlines: the photo changed.')).toBeInTheDocument()
  })

  it('US-08 #1: saves draft before uploading photo to newly added viewpoint', async () => {
    mockFetch({
      'POST /admin/lots/test-lot/views/V3/reference': {
        status: 201,
        body: { uploadUrl: '/api/_test/uploads/slot-1', expiresAt: '2099-01-01T00:00:00Z' },
      },
      'POST /admin/lots/test-lot/views/V3/reference/complete': {
        status: 200,
        body: {
          viewId: 'V3',
          referenceImage: { url: '/api/_test/objects/ref-v3.jpg', width: 1000, height: 750 },
        },
      },
    })

    const onSave = vi.fn().mockResolvedValue(rylanDraftFixture)
    const { user } = renderPanel({ viewId: 'V3', onSave })

    const file = new File(['new-photo-bytes'], 'new.jpg', { type: 'image/jpeg' })
    const input = screen.getByTestId('reference-file-input')
    await user.upload(input, file)

    // onSave was called and completed before upload slot was requested
    expect(onSave).toHaveBeenCalled()
  })

  it('US-08 #2: clicking "Done" in drawing tools deselects the space', async () => {
    const { onSelectSpace, user } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a01' })

    const doneBtn = screen.getByTestId('done-drawing-btn')
    expect(doneBtn).toHaveTextContent('Done')
    await user.click(doneBtn)

    expect(onSelectSpace).toHaveBeenCalledWith(null)
  })

  it('pressing Escape key deselects the selected space', async () => {
    const { onSelectSpace } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a01' })

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onSelectSpace).toHaveBeenCalledWith(null)
  })

  // --- US-08 #2: Outline a Space -------------------------------------------
  it('US-08 #2: clicking 4 corners outlines selected space and shows message', async () => {
    const { onChange, onSave } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a03' })

    // Prompt shows initial state
    expect(screen.getByText('Click the 4 corners of A-03 (0 of 4)')).toBeInTheDocument()

    const svg = screen.getByTestId('photo-svg')

    // Click 1
    fireEvent.click(svg, { clientX: 50, clientY: 50 })
    expect(screen.getByText(/Click the 4 corners of A-03 \(1 of 4\)/)).toBeInTheDocument()

    // Click 2
    fireEvent.click(svg, { clientX: 150, clientY: 50 })
    expect(screen.getByText(/Click the 4 corners of A-03 \(2 of 4\)/)).toBeInTheDocument()

    // Click 3
    fireEvent.click(svg, { clientX: 150, clientY: 150 })
    expect(screen.getByText(/Click the 4 corners of A-03 \(3 of 4\)/)).toBeInTheDocument()

    expect(onSave).not.toHaveBeenCalled() // a partial outline is not saved

    // Click 4 (completes outline)
    fireEvent.click(svg, { clientX: 50, clientY: 150 })

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledTimes(1) // the finished outline is saved to the draft
    const updatedDraft: DraftLayout = onChange.mock.calls[0][0]
    const v1 = updatedDraft.viewpoints.find((v) => v.viewId === 'V1')!
    expect(v1.outlines['sp_a03']).toHaveLength(4)
    expect(v1.outlineReview?.['sp_a03']).toEqual({ source: 'drawn', status: 'accepted' })

    // Exact user-facing message from US-08 #2
    expect(screen.getByText('A-03 outlined in V1')).toBeInTheDocument()
  })

  // --- US-08 #3: Adjust a Polygon ------------------------------------------
  it('US-08 #3: dragging a corner handle emits updated polygon on pointer up', async () => {
    const { onChange, onSave } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a01' })

    // A-01 already has an outline in V1; corner handles are shown
    const handle0 = screen.getByTestId('corner-handle-0')
    expect(handle0).toBeInTheDocument()

    // Start drag on handle 0
    fireEvent.pointerDown(handle0, { clientX: 50, clientY: 100 })

    // Move to new position (200, 200) -> 200/500 = 0.4
    fireEvent.pointerMove(window, { clientX: 200, clientY: 200 })
    expect(onSave).not.toHaveBeenCalled()

    // Pointer up saves to draft
    fireEvent.pointerUp(window)

    // Trailing click from mouse release must not start a new drawing or reset outline
    const svg = screen.getByRole('img', { name: /Reference for North corner/i })
    fireEvent.click(svg, { clientX: 200, clientY: 200 })

    expect(screen.queryByText(/Click the 4 corners/i)).not.toBeInTheDocument()
    expect(screen.queryByTestId('partial-clicks')).not.toBeInTheDocument()

    expect(onChange).toHaveBeenCalledTimes(1)
    // US-08 #3: "the change is saved to the draft", on pointer up, without pressing Save
    expect(onSave).toHaveBeenCalledTimes(1)
    const updatedDraft: DraftLayout = onChange.mock.calls[0][0]
    const v1 = updatedDraft.viewpoints.find((v) => v.viewId === 'V1')!
    expect(v1.outlines['sp_a01']).toBeDefined()
    expect(v1.outlines['sp_a01']).toContainEqual([0.4, 0.4])
  })

  // --- US-08 #4: One Space in Two Viewpoints --------------------------------
  it('US-08 #4: shows correct multi-view count for spaces across viewpoints', () => {
    renderPanel({ viewId: 'V1' })

    // sp_a01 is outlined in V1 and V2 -> "A-01: 2 views"
    const itemA01 = screen.getByTestId('space-item-sp_a01')
    expect(itemA01).toHaveTextContent('A-01: 2 views')

    // sp_a02 is outlined in V1 only -> "A-02: 1 view"
    const itemA02 = screen.getByTestId('space-item-sp_a02')
    expect(itemA02).toHaveTextContent('A-02: 1 view')

    // sp_a03 has no outline -> "A-03: 0 views"
    const itemA03 = screen.getByTestId('space-item-sp_a03')
    expect(itemA03).toHaveTextContent('A-03: 0 views')
  })

  // --- US-08 #5: Cancel an Outline Midway ----------------------------------
  it('US-08 #5: Esc key cancels partial outline without saving', () => {
    const { onChange } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a03' })

    const svg = screen.getByTestId('photo-svg')
    // Click 2 corners
    fireEvent.click(svg, { clientX: 50, clientY: 50 })
    fireEvent.click(svg, { clientX: 100, clientY: 50 })
    expect(screen.getByText(/Click the 4 corners of A-03 \(2 of 4\)/)).toBeInTheDocument()

    // Press Escape
    fireEvent.keyDown(window, { key: 'Escape' })

    // Discarded: resets to 0 of 4, onChange was never called
    expect(screen.getByText('Click the 4 corners of A-03 (0 of 4)')).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
  })

  // --- US-08 #6: Linked Highlight ------------------------------------------
  it('US-08 #6: hovering polygon calls onHoverSpace, and hoveredSpaceId highlights polygon', () => {
    const onHoverSpace = vi.fn()
    const { rerender } = renderPanel({ viewId: 'V1', onHoverSpace, hoveredSpaceId: null })

    const polygonA01 = screen.getByTestId('space-polygon-sp_a01')
    fireEvent.pointerEnter(polygonA01)
    expect(onHoverSpace).toHaveBeenCalledWith('sp_a01')

    fireEvent.pointerLeave(polygonA01)
    expect(onHoverSpace).toHaveBeenCalledWith(null)

    // Re-render with hoveredSpaceId="sp_a01"
    rerender(
      <ReferencePhotoPanel
        lotId="test-lot"
        draft={structuredClone(rylanDraftFixture)}
        viewId="V1"
        onViewChange={vi.fn()}
        onChange={vi.fn()}
        onReferenceUploaded={vi.fn()}
        issues={[]}
        selectedSpaceId={null}
        onSelectSpace={vi.fn()}
        hoveredSpaceId="sp_a01"
        onHoverSpace={onHoverSpace}
      />,
    )

    const updatedPolygon = screen.getByTestId('space-polygon-sp_a01')
    expect(updatedPolygon).toHaveClass('ref-polygon--hovered')
  })

  // --- Add Viewpoint -------------------------------------------------------
  it('adds a new viewpoint and calls onChange and onViewChange', async () => {
    const { user, onChange, onViewChange } = renderPanel({ viewId: 'V1' })

    await user.click(screen.getByRole('button', { name: '+ Viewpoint' }))
    const nameInput = screen.getByPlaceholderText('e.g. South Corner')
    await user.type(nameInput, 'South Gate')
    await user.click(screen.getByRole('button', { name: 'Add Viewpoint' }))

    expect(onChange).toHaveBeenCalledTimes(1)
    const nextDraft: DraftLayout = onChange.mock.calls[0][0]
    expect(nextDraft.viewpoints).toHaveLength(4)
    expect(nextDraft.viewpoints[3]).toEqual({
      viewId: 'V4',
      name: 'South Gate',
      referenceImage: null,
      outlines: {},
      outlineReview: {},
    })
    expect(onViewChange).toHaveBeenCalledWith('V4')
  })

  it('says so when a new viewpoint could not be saved', async () => {
    const { user } = renderPanel({ viewId: 'V1', onSave: async () => null })

    await user.click(screen.getByRole('button', { name: '+ Viewpoint' }))
    await user.type(screen.getByPlaceholderText('e.g. South Corner'), 'South Gate')
    await user.click(screen.getByRole('button', { name: 'Add Viewpoint' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'South Gate (V4) is not saved yet. Save the draft to keep it.',
    )
  })

  // --- Forward-Compatible Proposed Outlines --------------------------------
  it('allows accepting or rejecting proposed outlines', async () => {
    const { user, onChange } = renderPanel({ viewId: 'V1' })

    // sp_a02 has status: "pending" in rylanDraftFixture
    const banner = screen.getByTestId('proposal-banner-sp_a02')
    expect(banner).toBeInTheDocument()

    // Accept proposal
    await user.click(within(banner).getByRole('button', { name: 'Accept proposal for A-02' }))

    expect(onChange).toHaveBeenCalledTimes(1)
    const updatedDraft: DraftLayout = onChange.mock.calls[0][0]
    const v1 = updatedDraft.viewpoints.find((v) => v.viewId === 'V1')!
    expect(v1.outlineReview?.['sp_a02']).toEqual({ source: 'proposed', status: 'accepted' })
  })

  it('rejecting a proposed outline removes it', async () => {
    const { user, onChange, onSave } = renderPanel({ viewId: 'V1' })

    const banner = screen.getByTestId('proposal-banner-sp_a02')
    await user.click(within(banner).getByRole('button', { name: 'Reject proposal for A-02' }))

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledTimes(1)
    const updatedDraft: DraftLayout = onChange.mock.calls[0][0]
    const v1 = updatedDraft.viewpoints.find((v) => v.viewId === 'V1')!
    expect(v1.outlines['sp_a02']).toBeUndefined()
    expect(v1.outlineReview?.['sp_a02']).toBeUndefined()
  })

  // --- Delete outline ------------------------------------------------------
  it('allows deleting an existing outline', async () => {
    const { user, onChange, onSave } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a01' })

    const deleteBtn = screen.getByRole('button', { name: 'Clear outline' })
    await user.click(deleteBtn)

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onSave).toHaveBeenCalledTimes(1)
    const updatedDraft: DraftLayout = onChange.mock.calls[0][0]
    const v1 = updatedDraft.viewpoints.find((v) => v.viewId === 'V1')!
    expect(v1.outlines['sp_a01']).toBeUndefined()
  })

  // --- Corner Fix / Undo ---------------------------------------------------
  it('allows undoing a misclicked corner with button and Backspace', async () => {
    const { user } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a03' })
    const svg = screen.getByTestId('photo-svg')

    // Click 2 corners
    fireEvent.click(svg, { clientX: 50, clientY: 50 })
    fireEvent.click(svg, { clientX: 100, clientY: 50 })
    expect(screen.getByText(/Click the 4 corners of A-03 \(2 of 4\)/)).toBeInTheDocument()

    // Undo via button
    const undoBtn = screen.getByTestId('undo-corner-btn')
    await user.click(undoBtn)
    expect(screen.getByText(/Click the 4 corners of A-03 \(1 of 4\)/)).toBeInTheDocument()

    // Place another corner, then undo via Backspace key
    fireEvent.click(svg, { clientX: 120, clientY: 60 })
    expect(screen.getByText(/Click the 4 corners of A-03 \(2 of 4\)/)).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Backspace' })
    expect(screen.getByText(/Click the 4 corners of A-03 \(1 of 4\)/)).toBeInTheDocument()
  })

  // --- Pointer-events isolation during drawing -----------------------------
  it('prevents adjacent polygons from intercepting clicks when drawing', () => {
    const { onSelectSpace } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a03' })
    const svg = screen.getByTestId('photo-svg')

    // While outlining sp_a03, existing space sp_a01 polygon has pointer-events: none
    const polygonA01 = screen.getByTestId('space-polygon-sp_a01')
    expect(polygonA01).toHaveStyle({ pointerEvents: 'none' })

    // Clicking does not switch space to sp_a01, it adds a corner to sp_a03
    fireEvent.click(svg, { clientX: 64, clientY: 72 })
    expect(onSelectSpace).not.toHaveBeenCalledWith('sp_a01')
    expect(screen.getByText(/Click the 4 corners of A-03 \(1 of 4\)/)).toBeInTheDocument()
  })

  // --- Proposed outline prompt banner actions ------------------------------
  it('shows Accept and Reject buttons when a proposed space is selected', async () => {
    const { user, onChange } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a02' })

    expect(screen.getByTestId('proposed-prompt')).toBeInTheDocument()
    const acceptBtn = screen.getByTestId('accept-proposal-btn')
    await user.click(acceptBtn)

    expect(onChange).toHaveBeenCalledTimes(1)
    const updatedDraft: DraftLayout = onChange.mock.calls[0][0]
    const v1 = updatedDraft.viewpoints.find((v) => v.viewId === 'V1')!
    expect(v1.outlineReview?.['sp_a02']).toEqual({ source: 'proposed', status: 'accepted' })
  })

  // --- The layout proposer (HDD §4.6) ------------------------------------
  const STALL = {
    polygon: [
      [0.7, 0.7],
      [0.78, 0.7],
      [0.78, 0.85],
      [0.7, 0.85],
    ],
    evidence: 0.3,
    row: 0,
    col: 0,
    mapRect: { x: 0, y: 0, w: 0.08, h: 0.15 },
    partial: false,
  }
  /** The fixture with every active space outlined in V1, so found stalls have nothing to match. */
  function outlinedDraft(): DraftLayout {
    const draft = structuredClone(rylanDraftFixture)
    const v1 = draft.viewpoints.find((v) => v.viewId === 'V1')!
    v1.outlines.sp_a03 = [
      [0.4, 0.2],
      [0.5, 0.2],
      [0.5, 0.3],
      [0.4, 0.3],
    ]
    v1.outlines.sp_a04 = [
      [0.5, 0.2],
      [0.6, 0.2],
      [0.6, 0.3],
      [0.5, 0.3],
    ]
    return draft
  }
  const RUN = {
    runId: 'r1',
    lotId: 'test-lot',
    viewId: 'V1',
    requestedBy: 'admin@example.edu',
    requestedAt: '2026-10-30T12:00:00Z',
    photoChanged: false,
  }

  it('finds stalls on the photo and adds them as pending proposals', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let polls = 0
      const fetchMock = mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED', stalls: [] } },
        'GET /admin/lots/test-lot/views/V1/proposals': () => {
          polls++
          return polls < 2
            ? { body: { ...RUN, status: 'PROCESSING', stalls: [] } }
            : { body: { ...RUN, status: 'COMPLETE', stalls: [STALL] } }
        },
      })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange, onSave } = renderPanel({ draft: outlinedDraft(), viewId: 'V1' })

      await user.click(screen.getByTestId('find-stalls-btn'))
      expect(await screen.findByTestId('finding-stalls')).toHaveTextContent('Finding stalls in V1')
      expect(screen.getByTestId('find-stalls-btn')).toBeDisabled()
      await pollUntil(() => expect(polls).toBe(1))
      expect(onChange).not.toHaveBeenCalled() // still processing
      await pollUntil(() => expect(onChange).toHaveBeenCalledTimes(1))
      expect(onSave).toHaveBeenCalledTimes(1)
      const next: DraftLayout = onChange.mock.calls[0][0]
      const added = next.spaces.filter((sp) => !rylanDraftFixture.spaces.some((o) => o.spaceId === sp.spaceId))
      expect(added).toHaveLength(1)
      const v1 = next.viewpoints.find((v) => v.viewId === 'V1')!
      expect(v1.outlines[added[0].spaceId]).toEqual(STALL.polygon)
      expect(v1.outlineReview?.[added[0].spaceId]).toEqual({
        source: 'proposed',
        status: 'pending',
        evidence: 0.3,
        newSpace: true,
      })
      expect(screen.getByText(/Proposed 1 stall in V1/)).toBeInTheDocument()
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('on a new lot seen at an angle, lays the stalls found from parked cars out in rows from above', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED', stalls: [] } },
        'GET /admin/lots/test-lot/views/V1/proposals': { body: { ...RUN, status: 'COMPLETE', stalls: PKLOT_CAR_STALLS } },
      })
      const base = rylanDraftFixture
      const draft: DraftLayout = {
        ...base,
        basedOnVersion: null,
        spaces: [],
        viewpoints: base.viewpoints.map((v) =>
          v.viewId === 'V1'
            ? { ...v, referenceImage: { ...v.referenceImage!, width: 1280, height: 720 }, outlines: {}, outlineReview: {} }
            : { ...v, outlines: {}, outlineReview: {} },
        ),
      }
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange } = renderPanel({ draft, viewId: 'V1' })
      await user.click(screen.getByTestId('find-stalls-btn'))
      await pollUntil(() => expect(onChange).toHaveBeenCalledTimes(1))
      const next: DraftLayout = onChange.mock.calls[0][0]
      // Six of the eight cars left out of the rows are put back as the weakest proposals, in cells.
      const review = next.viewpoints.find((v) => v.viewId === 'V1')!.outlineReview
      const putBack = next.spaces.filter((sp) => review[sp.spaceId]?.evidence === STRAY_EVIDENCE)
      expect(putBack.map((sp) => sp.label).sort()).toEqual(['B-02', 'C-01', 'D-01', 'G-09', 'H-01', 'H-02'])
      const rows = next.spaces.filter((sp) => !putBack.includes(sp))
      expect(new Set(rows.map((sp) => sp.label[0])).size).toBe(7)
      // The paint beside the cars gives the angle: every stall of the rows at 45 degrees.
      expect(rows.every((sp) => sp.skewDeg === 45)).toBe(true)
      expect(
        screen.getByText(
          /Found 39 parked cars in V1 and laid the lot out from above in 7 rows; 7 empty stalls between them; 6 cars off the rows added where the photo puts them, check those first; 2 left out\. Review them, weakest first\./,
        ),
      ).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('on a lot already mapped, proposes the stalls from parked cars and lays the lot out only when asked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED', stalls: [] } },
        'GET /admin/lots/test-lot/views/V1/proposals': { body: { ...RUN, status: 'COMPLETE', stalls: PKLOT_CAR_STALLS } },
      })
      const base = rylanDraftFixture
      // Published, with four spaces the admin placed on the map and outlined on the photo (on four cars).
      const mine = PKLOT_CAR_STALLS.slice(0, 4).map((_, k) => ({
        spaceId: `mine${k}`,
        label: `Q-0${k + 1}`,
        type: 'STANDARD' as const,
        rect: { x: 40 + 50 * k, y: 40, w: 40, h: 80 },
        retired: false,
      }))
      const outlines = Object.fromEntries(mine.map((sp, k) => [sp.spaceId, PKLOT_CAR_STALLS[k].polygon as Outline]))
      const outlineReview = Object.fromEntries(mine.map((sp) => [sp.spaceId, { source: 'drawn' as const, status: 'accepted' as const }]))
      const draft: DraftLayout = {
        ...base,
        basedOnVersion: 1,
        spaces: mine,
        viewpoints: base.viewpoints.map((v) =>
          v.viewId === 'V1'
            ? { ...v, referenceImage: { ...v.referenceImage!, width: 1280, height: 720 }, outlines, outlineReview }
            : { ...v, outlines: {}, outlineReview: {} },
        ),
      }
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange, onSave, rerender } = renderPanel({ draft, viewId: 'V1' })
      await user.click(screen.getByTestId('find-stalls-btn'))
      await pollUntil(() => expect(onChange).toHaveBeenCalledTimes(1))
      // Proposals only: the admin's spaces keep their names and row, nothing leans yet.
      const proposed: DraftLayout = onChange.mock.calls[0][0]
      expect(proposed.spaces.slice(0, 4).map((sp) => [sp.label, sp.rect.y])).toEqual(mine.map((sp) => [sp.label, 40]))
      expect(proposed.spaces.some((sp) => sp.skewDeg)).toBe(false)
      expect(screen.getByText(/^Proposed \d+ stalls in V1/)).toBeInTheDocument()
      // The page hands the saved draft back, as it does after every edit.
      rerender(
        <ReferencePhotoPanel
          lotId="test-lot"
          draft={proposed}
          viewId="V1"
          onViewChange={vi.fn()}
          onChange={onChange}
          onReferenceUploaded={vi.fn()}
          issues={[]}
          selectedSpaceId={null}
          onSelectSpace={vi.fn()}
          hoveredSpaceId={null}
          onHoverSpace={vi.fn()}
          onSave={onSave}
        />,
      )
      const offer = screen.getByTestId('lay-out-from-cars')
      await user.click(within(offer).getByRole('button', { name: 'Lay out the lot from the cars' }))
      const laid: DraftLayout = onChange.mock.lastCall![0]
      expect(laid.spaces.some((sp) => sp.skewDeg === 45)).toBe(true)
      expect(screen.getByText(/laid the lot out from above in \d+ rows/)).toBeInTheDocument()
      expect(screen.queryByTestId('lay-out-from-cars')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  /** Let the stall finder's polls run (fake timers) until `check` passes. */
  async function pollUntil(check: () => void) {
    await vi.waitFor(async () => {
      await act(() => vi.advanceTimersByTimeAsync(500))
      check()
    })
  }

  it('follows a run already going for this photo instead of starting another', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': {
          status: 409,
          body: { error: 'proposal_running', message: 'Already finding stalls on this photo', runId: 'r1' },
        },
        'GET /admin/lots/test-lot/views/V1/proposals': { body: { ...RUN, status: 'COMPLETE', stalls: [STALL] } },
      })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange } = renderPanel({ draft: outlinedDraft(), viewId: 'V1' })
      await user.click(screen.getByTestId('find-stalls-btn'))
      await pollUntil(() => expect(onChange).toHaveBeenCalledTimes(1))
    } finally {
      vi.useRealTimers()
    }
  })

  it('leaves out a stall rejected before, and proposes it again when asked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fetchMock = mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED' } },
        'GET /admin/lots/test-lot/views/V1/proposals': { body: { ...RUN, status: 'COMPLETE', stalls: [STALL] } },
      })
      const draft = outlinedDraft()
      draft.viewpoints.find((v) => v.viewId === 'V1')!.rejectedStalls = [STALL.polygon as Outline]
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange, onSave, rerender } = renderPanel({ draft, viewId: 'V1' })
      await user.click(screen.getByTestId('find-stalls-btn'))
      await pollUntil(() => expect(screen.getByTestId('rejected-skipped')).toHaveTextContent('Left out 1 stall you rejected before.'))
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.getByText(/No new stalls found in V1 \(1 you rejected before\)/)).toBeInTheDocument()

      const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST').length
      await user.click(screen.getByRole('button', { name: 'Propose them again' }))
      const forgotten: DraftLayout = onChange.mock.calls[0][0]
      expect(forgotten.viewpoints.find((v) => v.viewId === 'V1')!.rejectedStalls).toEqual([])
      expect(screen.queryByTestId('rejected-skipped')).not.toBeInTheDocument()
      // The page hands the edited draft back; Find stalls runs again and now proposes the stall.
      rerender(
        <ReferencePhotoPanel
          lotId="test-lot"
          draft={forgotten}
          viewId="V1"
          onViewChange={vi.fn()}
          onChange={onChange}
          onReferenceUploaded={vi.fn()}
          issues={[]}
          selectedSpaceId={null}
          onSelectSpace={vi.fn()}
          hoveredSpaceId={null}
          onHoverSpace={vi.fn()}
          onSave={onSave}
        />,
      )
      await pollUntil(() => expect(onChange).toHaveBeenCalledTimes(2))
      expect(posts()).toBe(2)
      const proposed: DraftLayout = onChange.mock.calls[1][0]
      expect(Object.values(proposed.viewpoints.find((v) => v.viewId === 'V1')!.outlines)).toContainEqual(STALL.polygon)
    } finally {
      vi.useRealTimers()
    }
  })

  it('says why finding stalls failed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED' } },
        'GET /admin/lots/test-lot/views/V1/proposals': {
          body: { ...RUN, status: 'FAILED', error: 'The reference photo changed; run it again' },
        },
      })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange } = renderPanel({ viewId: 'V1' })
      await user.click(screen.getByTestId('find-stalls-btn'))
      await pollUntil(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Could not find stalls: The reference photo changed; run it again',
        ),
      )
      expect(onChange).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('will not add found stalls it cannot match to the lot\'s spaces', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED' } },
        'GET /admin/lots/test-lot/views/V1/proposals': { body: { ...RUN, status: 'COMPLETE', stalls: [STALL] } },
      })
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      const { onChange } = renderPanel({ viewId: 'V1' }) // A-03 and A-04 have no outline in V1
      await user.click(screen.getByTestId('find-stalls-btn'))
      await pollUntil(() => expect(screen.getByRole('alert')).toHaveTextContent(/Outline 4 of this lot's spaces/))
      expect(onChange).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('lists spaces by label, numbers in order', () => {
    const draft = structuredClone(rylanDraftFixture)
    draft.spaces = [
      { ...draft.spaces[0], spaceId: 'sp_z', label: 'B-10' },
      { ...draft.spaces[1], spaceId: 'sp_y', label: 'A-02' },
      { ...draft.spaces[2], spaceId: 'sp_x', label: 'B-02' },
    ]
    renderPanel({ draft, viewId: 'V2' })
    const rows = screen.getAllByTestId(/^space-item-/)
    expect(rows.map((r) => r.dataset.testid)).toEqual(['space-item-sp_y', 'space-item-sp_x', 'space-item-sp_z'])
  })

  it('offers to find stalls on a photo with no outlines yet', () => {
    const draft = structuredClone(rylanDraftFixture)
    const v1 = draft.viewpoints.find((v) => v.viewId === 'V1')!
    v1.outlines = {}
    v1.outlineReview = {}
    renderPanel({ draft, viewId: 'V1' })
    expect(screen.getByTestId('find-stalls-prompt')).toHaveTextContent('Find stalls on this photo?')
  })

  it('has no Find stalls without a reference photo', () => {
    renderPanel({ viewId: 'V3' })
    expect(screen.queryByTestId('find-stalls-btn')).not.toBeInTheDocument()
  })

  it('lists proposals weakest first and rejecting a found stall removes its space', async () => {
    const draft = structuredClone(rylanDraftFixture)
    const v1 = draft.viewpoints.find((v) => v.viewId === 'V1')!
    v1.outlineReview = {
      ...v1.outlineReview,
      sp_a01: { source: 'proposed', status: 'pending', evidence: 0.9 },
      sp_a02: { source: 'proposed', status: 'pending', evidence: 0.2, newSpace: true },
    }
    const { user, onChange } = renderPanel({ draft, viewId: 'V1' })
    const items = within(screen.getByTestId('proposal-review')).getAllByRole('listitem')
    expect(items.map((li) => li.dataset.testid)).toEqual(['proposal-banner-sp_a02', 'proposal-banner-sp_a01'])
    expect(items[0]).toHaveTextContent('Weak 20%')
    expect(items[1]).toHaveTextContent('Strong 90%')

    await user.click(within(items[0]).getByRole('button', { name: 'Reject proposal for A-02' }))
    const next: DraftLayout = onChange.mock.calls[0][0]
    expect(next.spaces.some((sp) => sp.spaceId === 'sp_a02')).toBe(false) // the proposer made it
    expect(next.viewpoints.find((v) => v.viewId === 'V1')!.outlines['sp_a02']).toBeUndefined()
  })

  it('accepts or rejects every proposal at once', async () => {
    const draft = structuredClone(rylanDraftFixture)
    const v1 = draft.viewpoints.find((v) => v.viewId === 'V1')!
    v1.outlineReview = { ...v1.outlineReview, sp_a01: { source: 'proposed', status: 'pending', evidence: 0.5 } }
    const { user, onChange } = renderPanel({ draft, viewId: 'V1' })

    await user.click(screen.getByTestId('accept-all-proposals-btn'))
    const accepted = onChange.mock.calls[0][0].viewpoints.find((v) => v.viewId === 'V1')!
    expect(accepted.outlineReview?.sp_a01).toEqual({ source: 'proposed', status: 'accepted', evidence: 0.5 })
    expect(accepted.outlineReview?.sp_a02?.status).toBe('accepted')

    // Asked in the page: a native confirm an embedded browser cancels must not block it.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    await user.click(screen.getByTestId('reject-all-proposals-btn'))
    expect(onChange).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onChange).toHaveBeenCalledTimes(1)
    await user.click(screen.getByTestId('reject-all-proposals-btn'))
    await user.click(screen.getByTestId('confirm-reject-all-btn'))
    expect(confirm).not.toHaveBeenCalled()
    const rejected = onChange.mock.calls[1][0].viewpoints.find((v) => v.viewId === 'V1')!
    expect(rejected.outlines.sp_a01).toBeUndefined()
    expect(rejected.outlines.sp_a02).toBeUndefined()
  })

  // --- Reference photo loading ---------------------------------------------
  const V1_URL = '/api/_test/objects/reference/test-lot/V1/2585ffab2de3.jpg'
  const photo = () => screen.getByRole('img', { name: 'Reference for North Corner' })

  function withV1Url(url: string): DraftLayout {
    const draft = structuredClone(rylanDraftFixture)
    draft.viewpoints = draft.viewpoints.map((v) =>
      v.viewId === 'V1' && v.referenceImage ? { ...v, referenceImage: { ...v.referenceImage, url } } : v,
    )
    return draft
  }

  /** The panel showing `viewId` of `draft`, for rerendering with a re-signed or replaced photo. */
  function panelFor(draft: DraftLayout, viewId = 'V1') {
    return (
      <ReferencePhotoPanel
        lotId="test-lot"
        draft={draft}
        viewId={viewId}
        onViewChange={vi.fn()}
        onChange={vi.fn()}
        onReferenceUploaded={vi.fn()}
        issues={[]}
        selectedSpaceId={null}
        onSelectSpace={vi.fn()}
        hoveredSpaceId={null}
        onHoverSpace={vi.fn()}
      />
    )
  }

  it('a photo that fails to load shows an error and Reload photo, never a stand-in photo', async () => {
    const { user, onReferenceUploaded } = renderPanel({ viewId: 'V1' })
    expect(screen.getByText('Loading photo…')).toBeInTheDocument()
    fireEvent.error(photo())

    expect(screen.getByRole('alert')).toHaveTextContent('The reference photo did not load')
    expect(photo()).toHaveAttribute('src', V1_URL) // nothing else is shown under the outlines

    await user.click(screen.getByRole('button', { name: 'Reload photo' }))
    expect(onReferenceUploaded).toHaveBeenCalledTimes(1) // fetches fresh signed URLs
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Loading photo…')).toBeInTheDocument()
  })

  it('keeps a loaded photo when a save re-signs its URL, and loads a replaced photo', () => {
    const { rerender } = render(panelFor(withV1Url(`${V1_URL}?sig=1`)))
    const img = photo()
    fireEvent.load(img)
    expect(screen.queryByText('Loading photo…')).not.toBeInTheDocument()

    rerender(panelFor(withV1Url(`${V1_URL}?sig=2`))) // same object, new signature
    expect(photo()).toBe(img) // not remounted
    expect(img).toHaveAttribute('src', `${V1_URL}?sig=1`) // not fetched again
    expect(screen.queryByText('Loading photo…')).not.toBeInTheDocument()

    const replaced = '/api/_test/objects/reference/test-lot/V1/ffffffffffff?sig=3'
    rerender(panelFor(withV1Url(replaced)))
    expect(photo()).toHaveAttribute('src', replaced)
    expect(screen.getByText('Loading photo…')).toBeInTheDocument()
  })

  it('shows the signed URL it was given, whatever its host', () => {
    const signed = 'https://bucket.example.com/ref-v2/photo?X-Amz-Signature=abc'
    render(panelFor(withV1Url(signed)))
    expect(photo()).toHaveAttribute('src', signed)
  })

  it('takes a re-signed URL for a photo that failed to load', () => {
    const { rerender } = render(panelFor(withV1Url(`${V1_URL}?sig=expired`)))
    fireEvent.error(photo())
    rerender(panelFor(withV1Url(`${V1_URL}?sig=fresh`)))
    expect(photo()).toHaveAttribute('src', `${V1_URL}?sig=fresh`)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  // --- Viewpoints and the spaces table -------------------------------------
  it('switching viewpoints shows that view’s photo and outlines', async () => {
    const { user, onViewChange, rerender } = renderPanel({ viewId: 'V1' })
    expect(photo()).toHaveAttribute('src', V1_URL)
    expect(screen.getByTestId('space-polygon-sp_a02')).toBeInTheDocument()

    await user.selectOptions(screen.getByRole('combobox', { name: 'Viewpoint' }), 'V2')
    expect(onViewChange).toHaveBeenCalledWith('V2')
    rerender(panelFor(structuredClone(rylanDraftFixture), 'V2'))

    expect(screen.getByRole('img', { name: 'Reference for East Gate' })).toHaveAttribute(
      'src',
      '/api/_test/objects/reference/test-lot/V2/2585ffab2de3.jpg',
    )
    expect(screen.getByTestId('space-polygon-sp_a01')).toBeInTheDocument()
    expect(screen.queryByTestId('space-polygon-sp_a02')).not.toBeInTheDocument()
  })

  it('the table and summary show outlined, proposed, unmapped and retired spaces', () => {
    renderPanel({ viewId: 'V1' })
    const badge = (spaceId: string) => within(screen.getByTestId(`space-item-${spaceId}`)).getAllByRole('cell')[3]
    expect(badge('sp_a01')).toHaveTextContent('Outlined')
    expect(badge('sp_a02')).toHaveTextContent('Proposed')
    expect(badge('sp_a03')).toHaveTextContent('Not outlined')
    expect(badge('sp_a04')).toHaveTextContent('Not outlined')
    expect(badge('sp_a05')).toHaveTextContent('Retired')

    const summary = screen.getByRole('region', { name: 'Viewpoint summary' })
    expect(summary).toHaveTextContent('5 spaces total')
    expect(summary).toHaveTextContent('3 outlined in V1')
    expect(summary).toHaveTextContent('1 proposed')
    // A-03 and A-04; the retired A-05's outline does not stand in for one of them.
    expect(summary).toHaveTextContent('2 unmapped')
  })

  // --- The photo does not move while a space is outlined -------------------
  /** Everything rendered above the photo in the panel, in document order. */
  function aboveThePhoto(container: HTMLElement): string {
    const section = container.querySelector('section.ref-panel')!
    const parts: string[] = []
    for (let el: Element = container.querySelector('.photo-view')!; el !== section; el = el.parentElement!) {
      for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) parts.unshift(sib.outerHTML)
    }
    return parts.join('\n')
  }

  it('nothing above the photo changes while a space is outlined', () => {
    const { container } = renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a03' })
    const svg = screen.getByTestId('photo-svg')
    const before = aboveThePhoto(container)

    fireEvent.click(svg, { clientX: 50, clientY: 50 }) // the prompt changes from 0 to 1 of 4
    expect(screen.getByText(/Click the 4 corners of A-03 \(1 of 4\)/)).toBeInTheDocument()
    expect(aboveThePhoto(container)).toBe(before)

    fireEvent.click(svg, { clientX: 150, clientY: 50 })
    fireEvent.click(svg, { clientX: 150, clientY: 150 })
    fireEvent.click(svg, { clientX: 50, clientY: 150 }) // a notice appears
    expect(screen.getByText('A-03 outlined in V1')).toBeInTheDocument()
    expect(aboveThePhoto(container)).toBe(before)
  })

  it('clears the outlined notice after a few seconds', () => {
    vi.useFakeTimers()
    try {
      renderPanel({ viewId: 'V1', selectedSpaceId: 'sp_a03' })
      const svg = screen.getByTestId('photo-svg')
      for (const [x, y] of [
        [50, 50],
        [150, 50],
        [150, 150],
        [50, 150],
      ]) {
        fireEvent.click(svg, { clientX: x, clientY: y })
      }
      expect(screen.getByText('A-03 outlined in V1')).toBeInTheDocument()
      act(() => vi.advanceTimersByTime(4000))
      expect(screen.queryByText('A-03 outlined in V1')).not.toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  // --- Drawing new spaces on the photo, synced to the schematic ------------
  describe('new spaces from the photo', () => {
    // Accepted outlines for A-01..A-04 laid out like their schematic rects (x/1000, y/600), so the
    // photo maps onto the schematic; A-05 has none and is active here.
    function syncedDraft(): DraftLayout {
      const draft = structuredClone(rylanDraftFixture)
      draft.spaces[4].retired = false
      const v1 = draft.viewpoints[0]
      v1.outlines = {}
      v1.outlineReview = {}
      for (const s of draft.spaces.slice(0, 4)) {
        const { x, y, w, h } = s.rect
        v1.outlines[s.spaceId] = [
          [x / 1000, y / 600],
          [(x + w) / 1000, y / 600],
          [(x + w) / 1000, (y + h) / 600],
          [x / 1000, (y + h) / 600],
        ]
        v1.outlineReview[s.spaceId] = { source: 'drawn', status: 'accepted' }
      }
      return draft
    }

    it('dragging a box on empty photo adds a space where the photo says it is, outlined and selected', () => {
      const { onChange, onSave, onSelectSpace } = renderPanel({ draft: syncedDraft() })
      const svg = screen.getByTestId('photo-svg')
      // 500 px wide test layout: x 325..360 px is 0.65..0.72 of the photo, so 650..720 on the schematic.
      fireEvent.pointerDown(svg, { clientX: 325, clientY: 42, button: 0 })
      fireEvent.pointerMove(window, { clientX: 340, clientY: 80 })
      expect(screen.getByTestId('photo-drawbox')).toBeInTheDocument()
      fireEvent.pointerUp(svg, { clientX: 360, clientY: 192 })
      fireEvent.click(svg, { clientX: 360, clientY: 192 }) // the click after release places no corner

      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onSave).toHaveBeenCalledTimes(1)
      const next: DraftLayout = onChange.mock.calls[0][0]
      const added = next.spaces.at(-1)!
      expect(added.label).toBe('A-06')
      expect(added.rect.x).toBeCloseTo(650, -1)
      expect(added.rect.y).toBeCloseTo(50, -1)
      expect(next.viewpoints[0].outlines[added.spaceId]).toEqual([
        [0.65, 0.084],
        [0.72, 0.084],
        [0.72, 0.384],
        [0.65, 0.384],
      ])
      expect(onSelectSpace).toHaveBeenLastCalledWith(added.spaceId)
      expect(screen.getByText('Added A-06 to the schematic')).toBeInTheDocument()
      expect(screen.queryByTestId('partial-clicks')).not.toBeInTheDocument()
    })

    it('Match schematic to photo moves the selected space into its photo cell', async () => {
      // A-05 is drawn on the photo in column 5 (right after A-04) but sits far away on the schematic.
      const draft = syncedDraft()
      draft.spaces[4] = { ...draft.spaces[4], rect: { x: 50, y: 400, w: 100, h: 180 } }
      draft.viewpoints[0].outlines['sp_a05'] = [
        [0.53, 50 / 600],
        [0.63, 50 / 600],
        [0.63, 230 / 600],
        [0.53, 230 / 600],
      ]
      const grid = fitGrid(draft.spaces.slice(0, 4))
      const { onChange, user } = renderPanel({ draft, selectedSpaceId: 'sp_a05', grid })
      await user.click(screen.getByTestId('match-photo-btn'))
      const moved = onChange.mock.calls[0][0].spaces.find((s: DraftSpace) => s.spaceId === 'sp_a05')
      expect(moved).toMatchObject({ label: 'A-05', rect: cellRect(grid, { row: 0, col: 4 }) })
    })

    it('Sync with schematic off flags only the selected space and moves nothing', async () => {
      const draft = syncedDraft()
      const { onChange, user } = renderPanel({ draft, selectedSpaceId: 'sp_a02' })
      await user.click(screen.getByTestId('photo-sync-toggle'))
      const next: DraftLayout = onChange.mock.calls[0][0]
      expect(next.spaces.filter((s) => s.unsynced).map((s) => s.spaceId)).toEqual(['sp_a02'])
      expect(next.spaces.map((s) => s.rect)).toEqual(draft.spaces.map((s) => s.rect))
      expect(next.viewpoints).toBe(draft.viewpoints)
      expect(screen.getByText(/Sync off for A-02/)).toBeInTheDocument()
    })

    it('with nothing selected, 4 clicks on empty photo add a new space', () => {
      const { onChange } = renderPanel({ draft: syncedDraft() })
      const svg = screen.getByTestId('photo-svg')
      fireEvent.click(svg, { clientX: 325, clientY: 42 })
      expect(screen.getByText('Click the 4 corners of the new space (1 of 4)')).toBeInTheDocument()
      fireEvent.click(svg, { clientX: 360, clientY: 42 })
      fireEvent.click(svg, { clientX: 360, clientY: 192 })
      expect(onChange).not.toHaveBeenCalled()
      fireEvent.click(svg, { clientX: 325, clientY: 192 })
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(onChange.mock.calls[0][0].spaces).toHaveLength(6)
    })

    it('four corners that fold onto each other are refused, not saved', () => {
      const { onChange } = renderPanel({ draft: syncedDraft() })
      const svg = screen.getByTestId('photo-svg')
      // The fourth click lands on the second corner again: a repeated corner.
      for (const [x, y] of [[100, 100], [200, 100], [200, 200], [200, 100]]) fireEvent.click(svg, { clientX: x, clientY: y })
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toHaveTextContent('Those corners do not make a four-sided shape')
      // The first three corners are kept; a good fourth adds the space and clears the message.
      fireEvent.click(svg, { clientX: 100, clientY: 200 })
      expect(onChange).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })

    it('pressing a corner handle without moving it changes nothing', () => {
      const draft = syncedDraft()
      draft.viewpoints[0].outlineReview['sp_a01'] = { source: 'proposed', status: 'accepted' }
      const { onChange, onSave } = renderPanel({ draft, selectedSpaceId: 'sp_a01' })
      fireEvent.pointerDown(screen.getByTestId('corner-handle-0'), { clientX: 25, clientY: 42 })
      fireEvent.pointerUp(window)
      expect(onChange).not.toHaveBeenCalled()
      expect(onSave).not.toHaveBeenCalled()
    })

    it('a corner dragged across the opposite edge is refused; a hand-corrected outline becomes drawn', () => {
      const draft = syncedDraft()
      draft.viewpoints[0].outlineReview['sp_a01'] = { source: 'proposed', status: 'accepted' }
      const { onChange } = renderPanel({ draft, selectedSpaceId: 'sp_a01' })
      // A-01 spans x 0.05..0.15 (25..75 px), y 50/600..230/600; corner 0 is top-left.
      fireEvent.pointerDown(screen.getByTestId('corner-handle-0'), { clientX: 25, clientY: 42 })
      fireEvent.pointerMove(window, { clientX: 125, clientY: 125 }) // past the right edge: a bowtie
      fireEvent.pointerUp(window)
      expect(onChange).not.toHaveBeenCalled()
      expect(screen.getByRole('alert')).toHaveTextContent('cross the outline over itself')

      fireEvent.pointerDown(screen.getByTestId('corner-handle-0'), { clientX: 25, clientY: 42 })
      fireEvent.pointerMove(window, { clientX: 30, clientY: 45 })
      fireEvent.pointerUp(window)
      expect(onChange.mock.calls[0][0].viewpoints[0].outlineReview['sp_a01']).toEqual({ source: 'drawn', status: 'accepted' })
    })

    it('after a box drag with no trailing click (touch), the next click still places a corner', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1000)
      renderPanel({ draft: syncedDraft() })
      const svg = screen.getByTestId('photo-svg')
      fireEvent.pointerDown(svg, { clientX: 400, clientY: 400, button: 0 })
      fireEvent.pointerMove(window, { clientX: 401, clientY: 401 }) // under the drag threshold: a tap
      fireEvent.pointerDown(svg, { clientX: 325, clientY: 42, button: 0 })
      fireEvent.pointerMove(window, { clientX: 360, clientY: 192 })
      fireEvent.pointerUp(svg, { clientX: 360, clientY: 192 })
      now.mockReturnValue(5000) // no click came; much later the admin taps a corner
      fireEvent.click(svg, { clientX: 100, clientY: 450 })
      expect(screen.getByText(/\(1 of 4\)/)).toBeInTheDocument()
    })

    it('dragging a side handle resizes the outline, and the schematic rect follows', () => {
      const { onChange } = renderPanel({ draft: syncedDraft(), selectedSpaceId: 'sp_a01' })
      // A-01's outline spans x 0.05..0.15 (25..75 px of 500); side 1 is its right side.
      fireEvent.pointerDown(screen.getByTestId('side-handle-1'), { clientX: 75, clientY: 117, button: 0 })
      fireEvent.pointerMove(window, { clientX: 100, clientY: 130 }) // only the sideways part counts
      fireEvent.pointerUp(window)
      const next: DraftLayout = onChange.mock.calls[0][0]
      const outline = next.viewpoints[0].outlines['sp_a01']
      expect(outline.map((p) => p[0])).toEqual([0.05, 0.2, 0.2, 0.05])
      expect(outline[1][1]).toBeCloseTo(50 / 600, 3)
      const rect = next.spaces.find((s) => s.spaceId === 'sp_a01')!.rect
      expect(rect.x).toBeCloseTo(50, 0)
      expect(rect.w).toBeCloseTo(150, 0)
    })

    it('dragging the selected outline moves it, and the schematic rect moves too', () => {
      const { onChange } = renderPanel({ draft: syncedDraft(), selectedSpaceId: 'sp_a01' })
      const polygon = screen.getByTestId('space-polygon-sp_a01').querySelector('polygon')!
      fireEvent.pointerDown(polygon, { clientX: 50, clientY: 100, button: 0 })
      fireEvent.pointerMove(window, { clientX: 60, clientY: 100 })
      fireEvent.pointerUp(window)
      const next: DraftLayout = onChange.mock.calls[0][0]
      expect(next.viewpoints[0].outlines['sp_a01'].map((p) => p[0])).toEqual([0.07, 0.17, 0.17, 0.07])
      expect(next.spaces.find((s) => s.spaceId === 'sp_a01')!.rect.x).toBeCloseTo(70, 0)
    })

    it('zooms the photo in and back to fit', async () => {
      const { user } = renderPanel({ draft: syncedDraft() })
      const zoom = screen.getByRole('group', { name: 'Photo zoom' })
      await user.click(within(zoom).getByRole('button', { name: 'Zoom photo in' }))
      expect(within(zoom).getByText('150%')).toBeInTheDocument()
      expect(document.querySelector('.photo-view__stage')).toHaveStyle({ transform: 'translate(0px, 0px) scale(1.5)' })
      await user.click(within(zoom).getByRole('button', { name: 'Fit' }))
      expect(within(zoom).getByText('100%')).toBeInTheDocument()
    })

    it('handles keep a usable size on screen however large the photo is', () => {
      const draft = syncedDraft()
      draft.viewpoints[0].referenceImage = { ...draft.viewpoints[0].referenceImage!, width: 2000, height: 1125 }
      renderPanel({ draft, selectedSpaceId: 'sp_a01' })
      // 2000 photo pixels drawn 500 px wide: a 6 px handle is 24 photo pixels.
      const dot = screen.getByTestId('corner-handle-0').querySelector('circle:not(.ref-handle__hit)')!
      expect(dot.getAttribute('r')).toBe('24')
    })

    it('a click on empty photo clears a selected, outlined space instead of drawing', () => {
      const { onChange, onSelectSpace } = renderPanel({ draft: syncedDraft(), selectedSpaceId: 'sp_a01' })
      fireEvent.click(screen.getByTestId('photo-svg'), { clientX: 400, clientY: 400 })
      expect(onSelectSpace).toHaveBeenLastCalledWith(null)
      expect(onChange).not.toHaveBeenCalled()
    })

    it('a selected space with no outline shows where the schematic puts it, and can take that outline', async () => {
      const { onChange, user } = renderPanel({ draft: syncedDraft(), selectedSpaceId: 'sp_a05' })
      expect(screen.getByTestId('suggested-outline')).toBeInTheDocument()
      await user.click(screen.getByTestId('use-suggestion-btn'))
      const v1 = onChange.mock.calls[0][0].viewpoints[0]
      const outline = v1.outlines['sp_a05']
      expect(outline[0][0]).toBeCloseTo(0.53, 3) // A-05's rect starts at x 530
      expect(outline[2][1]).toBeCloseTo(230 / 600, 3)
      expect(v1.outlineReview['sp_a05']).toEqual({ source: 'proposed', status: 'accepted' })
    })

    it('a suggestion from just a couple of outlined neighbours, none with nothing outlined', () => {
      const { unmount } = renderPanel({ selectedSpaceId: 'sp_a03' }) // V1 has outlines for A-01, A-02 and A-05
      expect(screen.getByTestId('suggested-outline')).toBeInTheDocument()
      unmount()
      const bare = structuredClone(rylanDraftFixture)
      bare.viewpoints[0].outlines = {}
      bare.viewpoints[0].outlineReview = {}
      renderPanel({ draft: bare, selectedSpaceId: 'sp_a03' })
      expect(screen.queryByTestId('suggested-outline')).not.toBeInTheDocument()
    })
  })

  describe('crop', () => {
    it('crops the photo to the lot and saves the crop for future uploads when asked', async () => {
      const { onChange, onSave, user } = renderPanel()
      await user.click(screen.getByTestId('crop-btn'))
      await user.click(screen.getByTestId('crop-rectangle'))
      expect(screen.getByTestId('crop-bar')).toHaveTextContent('Drag a box over the parking lot')
      expect(screen.getByTestId('apply-crop')).toBeDisabled()

      const svg = screen.getByTestId('photo-svg')
      // The test layout is 500 px square: 50..450 px across and 100..400 px down.
      fireEvent.pointerDown(svg, { clientX: 50, clientY: 100, button: 0 })
      fireEvent.pointerMove(window, { clientX: 450, clientY: 400 })
      fireEvent.pointerUp(window)
      fireEvent.click(svg, { clientX: 450, clientY: 400 }) // the click after a crop drag places no corner
      expect(screen.getByTestId('photo-crop')).toBeInTheDocument()

      await user.click(screen.getByTestId('keep-crop'))
      await user.click(screen.getByTestId('apply-crop'))
      expect(onChange).toHaveBeenCalledTimes(1)
      const v1 = onChange.mock.calls[0][0].viewpoints.find((v: { viewId: string }) => v.viewId === 'V1')!
      expect(v1.crop).toEqual({ x: 0.1, y: 0.2, w: 0.8, h: 0.6 })
      expect(v1.keepCrop).toBe(true)
      expect(v1.outlines).toEqual(rylanDraftFixture.viewpoints[0].outlines) // outlines untouched
      expect(onSave).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('crop-bar')).not.toBeInTheDocument()
    })

    it('shows a saved crop, clears it, and sends it with Find stalls', async () => {
      const fetchMock = mockFetch({
        'POST /admin/lots/test-lot/views/V1/proposals': { status: 202, body: { ...RUN, status: 'QUEUED', stalls: [] } },
      })
      const draft = structuredClone(rylanDraftFixture)
      draft.viewpoints[0].crop = { x: 0.1, y: 0.2, w: 0.8, h: 0.6 }
      draft.viewpoints[0].keepCrop = true
      const { onChange, user } = renderPanel({ draft })
      expect(screen.getByTestId('photo-crop')).toBeInTheDocument()

      await user.click(screen.getByTestId('find-stalls-btn'))
      const [, init] = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/proposals'))!
      expect(JSON.parse(String(init?.body))).toEqual({ crop: { x: 0.1, y: 0.2, w: 0.8, h: 0.6 } })

      await user.click(screen.getByTestId('crop-btn'))
      await user.click(screen.getByTestId('crop-rectangle'))
      await user.click(screen.getByRole('button', { name: 'Clear crop' }))
      const v1 = onChange.mock.calls[0][0].viewpoints[0]
      expect(v1.crop).toBeNull()
      expect(v1.keepCrop).toBe(false)
    })

    it('renders the reference photo with async decoding and high fetch priority', () => {
      renderPanel({ draft: rylanDraftFixture })
      const img = screen.getByRole('img', { name: 'Reference for North Corner' })
      expect(img).toHaveAttribute('decoding', 'async')
      expect(img).toHaveAttribute('fetchpriority', 'high')
    })

    it('Crop offers a rectangle or a custom shape, and closes the menu on a press elsewhere', async () => {
      const { user } = renderPanel()
      await user.click(screen.getByTestId('crop-btn'))
      const menu = screen.getByTestId('crop-menu')
      expect(menu).toHaveTextContent('Rectangle')
      expect(menu).toHaveTextContent('Custom')
      expect(screen.queryByTestId('crop-bar')).not.toBeInTheDocument()
      fireEvent.pointerDown(document.body)
      expect(screen.queryByTestId('crop-menu')).not.toBeInTheDocument()
    })

    it('a rectangle crop resizes from its sides and corners', async () => {
      const { onChange, user } = renderPanel()
      await user.click(screen.getByTestId('crop-btn'))
      await user.click(screen.getByTestId('crop-rectangle'))
      const svg = screen.getByTestId('photo-svg')
      fireEvent.pointerDown(svg, { clientX: 50, clientY: 100, button: 0 })
      fireEvent.pointerMove(window, { clientX: 450, clientY: 400 })
      fireEvent.pointerUp(window)
      // Pull the right side in, then the top-left corner down and right.
      fireEvent.pointerDown(screen.getByTestId('crop-handle-e'), { clientX: 450, clientY: 250, button: 0 })
      fireEvent.pointerMove(window, { clientX: 400, clientY: 250 })
      fireEvent.pointerUp(window)
      fireEvent.pointerDown(screen.getByTestId('crop-handle-nw'), { clientX: 50, clientY: 100, button: 0 })
      fireEvent.pointerMove(window, { clientX: 100, clientY: 150 })
      fireEvent.pointerUp(window)
      await user.click(screen.getByTestId('apply-crop'))
      expect(onChange.mock.calls[0][0].viewpoints[0].crop).toEqual({ x: 0.2, y: 0.3, w: 0.6, h: 0.5 })
    })

    it('a custom crop is clicked corner by corner and closes on its first corner', async () => {
      const { onChange, user } = renderPanel()
      await user.click(screen.getByTestId('crop-btn'))
      await user.click(screen.getByTestId('crop-custom'))
      expect(screen.getByTestId('apply-crop')).toBeDisabled()
      const svg = screen.getByTestId('photo-svg')
      fireEvent.click(svg, { clientX: 50, clientY: 100 })
      fireEvent.click(svg, { clientX: 450, clientY: 100 })
      fireEvent.click(svg, { clientX: 300, clientY: 250 }) // a misplaced corner, undone
      await user.keyboard('{Backspace}')
      fireEvent.click(svg, { clientX: 450, clientY: 400 })
      fireEvent.click(svg, { clientX: 250, clientY: 450 })
      fireEvent.click(svg, { clientX: 50, clientY: 400 })
      expect(screen.getByTestId('crop-clicks')).toBeInTheDocument()
      expect(screen.getByTestId('crop-bar')).toHaveTextContent('5 corners')
      fireEvent.click(svg, { clientX: 53, clientY: 102 }) // back on corner 1: the shape closes
      expect(screen.queryByTestId('crop-clicks')).not.toBeInTheDocument()
      expect(screen.getByTestId('photo-crop')).toBeInTheDocument()

      // A corner drags to reshape it.
      fireEvent.pointerDown(screen.getByTestId('crop-corner-3'), { clientX: 250, clientY: 450, button: 0 })
      fireEvent.pointerMove(window, { clientX: 250, clientY: 475 })
      fireEvent.pointerUp(window)
      await user.click(screen.getByTestId('apply-crop'))
      expect(onChange.mock.calls[0][0].viewpoints[0].crop).toEqual({
        x: 0.1,
        y: 0.2,
        w: 0.8,
        h: 0.75,
        polygon: [
          [0.1, 0.2],
          [0.9, 0.2],
          [0.9, 0.8],
          [0.5, 0.95],
          [0.1, 0.8],
        ],
      })
    })

    it('a custom crop closes with Enter, and refuses a shape that crosses itself', async () => {
      const { onChange, user } = renderPanel()
      await user.click(screen.getByTestId('crop-btn'))
      await user.click(screen.getByTestId('crop-custom'))
      const svg = screen.getByTestId('photo-svg')
      // A bow tie: its sides cross.
      for (const [x, y] of [[50, 100], [450, 400], [450, 100], [50, 400]]) fireEvent.click(svg, { clientX: x, clientY: y })
      await user.keyboard('{Enter}')
      expect(screen.getByRole('alert')).toHaveTextContent('crosses itself')
      expect(screen.getByTestId('apply-crop')).toBeDisabled()
      await user.keyboard('{Backspace}{Backspace}{Backspace}')
      for (const [x, y] of [[450, 100], [450, 400], [50, 400]]) fireEvent.click(svg, { clientX: x, clientY: y })
      await user.keyboard('{Enter}')
      await user.click(screen.getByTestId('apply-crop'))
      expect(onChange.mock.calls[0][0].viewpoints[0].crop.polygon).toHaveLength(4)
    })
  })
})
