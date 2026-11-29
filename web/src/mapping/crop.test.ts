import { describe, expect, it } from 'vitest'
import { cropFromBox, forgetUnsavedCrop, outsideCropPath, withCrop } from './crop'
import { rylanDraftFixture } from './fixtures/rylan'

describe('crop', () => {
  it('takes the box between two corners, clamped to the photo, and ignores a slip of the mouse', () => {
    expect(cropFromBox([0.9, 0.8], [0.1, -0.2])).toEqual({ x: 0.1, y: 0, w: 0.8, h: 0.8 })
    expect(cropFromBox([0.5, 0.5], [0.52, 0.9])).toBeNull()
  })

  it('dims everything outside the crop', () => {
    expect(outsideCropPath({ x: 0.1, y: 0.2, w: 0.5, h: 0.5 }, 1000, 500)).toBe('M0,0H1000V500H0Z M100,100V350H600V100Z')
  })

  it('a new photo keeps a crop saved for future uploads and drops one that was not', () => {
    const crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }
    const kept = withCrop(rylanDraftFixture, 'V1', crop, true)
    expect(forgetUnsavedCrop(kept, 'V1').viewpoints[0].crop).toEqual(crop)
    const once = withCrop(rylanDraftFixture, 'V1', crop, false)
    expect(forgetUnsavedCrop(once, 'V1').viewpoints[0].crop).toBeNull()
    // Clearing the crop also stops carrying it over.
    expect(withCrop(kept, 'V1', null, true).viewpoints[0].keepCrop).toBe(false)
  })
})
