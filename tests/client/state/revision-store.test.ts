/**
 * 两档共用的修订台胶水（`src/client/state/revision-store.ts`）：递增 / 当场读 / 归零；
 * 两台实例互不串味（回收站与归档的失效仍是两份版本源）。
 */
import { describe, expect, it } from 'vitest'
import { createRevisionScene } from '../../../src/client/state/revision-store.js'
import { createArchiveRevisionScene } from '../../../src/client/state/archive-store.js'
import { createTrashRevisionScene } from '../../../src/client/state/trash-store.js'

describe('createRevisionScene', () => {
  it('invalidate 递增、read 当场读、reset 归零', () => {
    const scene = createRevisionScene()
    expect(scene.read()).toBe(0)
    scene.invalidate()
    scene.invalidate()
    expect(scene.read()).toBe(2)
    scene.reset()
    expect(scene.read()).toBe(0)
  })

  it('两台实例各记各的修订：回收站与归档不共用版本源', () => {
    const trash = createTrashRevisionScene()
    const archive = createArchiveRevisionScene()
    trash.invalidate()
    expect(trash.read()).toBe(1)
    expect(archive.read()).toBe(0)
    archive.invalidate()
    expect(trash.read()).toBe(1)
    expect(archive.read()).toBe(1)
  })
})
