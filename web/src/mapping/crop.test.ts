import { describe, expect, it } from 'vitest'
import {
  cropFromBox,
  cropFromPolygon,
  crossesItself,
  forgetUnsavedCrop,
  moveCrop,
  moveCropCorner,
  outsideCropPath,
  resizeCrop,
  withCrop,
} from './crop'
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

  it('a custom crop is its shape with the bounding box, and refuses a bow tie or a sliver', () => {
    expect(cropFromPolygon([[0.1, 0.2], [0.9, 0.3], [0.5, 0.8]])).toEqual({
      x: 0.1,
      y: 0.2,
      w: 0.8,
      h: 0.6,
      polygon: [[0.1, 0.2], [0.9, 0.3], [0.5, 0.8]],
    })
    expect(crossesItself([[0, 0], [1, 1], [1, 0], [0, 1]])).toBe(true)
    expect(cropFromPolygon([[0, 0], [1, 1], [1, 0], [0, 1]])).toBeNull()
    expect(cropFromPolygon([[0.1, 0.1], [0.9, 0.1]])).toBeNull()
    expect(cropFromPolygon([[0.1, 0.1], [0.9, 0.1], [0.5, 0.12]])).toBeNull()
  })

  it('dims everything outside a custom crop', () => {
    const crop = cropFromPolygon([[0.1, 0.2], [0.9, 0.2], [0.5, 0.8]])!
    expect(outsideCropPath(crop, 1000, 500)).toBe('M0,0H1000V500H0Z M100,100L900,100L500,400Z')
  })

  it('resizes a rectangle from a side or corner and moves a crop inside the photo', () => {
    const crop = { x: 0.1, y: 0.2, w: 0.5, h: 0.5 }
    expect(resizeCrop(crop, 'e', [0.8, 0.9])).toEqual({ x: 0.1, y: 0.2, w: 0.7, h: 0.5 })
    expect(resizeCrop(crop, 'nw', [0.2, 0.3])).toEqual({ x: 0.2, y: 0.3, w: 0.4, h: 0.4 })
    expect(resizeCrop(crop, 'w', [0.59, 0.3])).toEqual(crop) // too thin: kept
    expect(moveCrop(crop, [0.9, -0.9])).toEqual({ x: 0.5, y: 0, w: 0.5, h: 0.5 })
    const shape = cropFromPolygon([[0.1, 0.2], [0.9, 0.2], [0.5, 0.8]])!
    expect(moveCropCorner(shape, 2, [0.5, 1]).h).toBe(0.8)
  })
})
