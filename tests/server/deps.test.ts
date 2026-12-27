import { expect, expectTypeOf, it } from 'vitest'
import { slicesOf } from '../../src/server/routes/dispatch.js'
import type { CoreDeps, DeleteDeps, DeleteSessionDeps, RemovalDeps } from '../../src/server/deps.js'
import { FS_CORE_METHODS, FS_REMOVAL_METHODS } from '../../src/server/adapters/ports/fs-port.js'
import type { HostPresencePort } from '../../src/server/adapters/ports/host-port.js'
import type { PresenceCapability } from '../../src/server/adapters/ports/presence-port.js'
import { createFakeDeps } from '../support/fake-deps.js'

it('类型收窄限制时钟、附件、文件删除和直接在场操作', () => {
  expectTypeOf<Extract<keyof CoreDeps, 'now' | 'attachments'>>().toBeNever()
  expectTypeOf<Exclude<keyof DeleteSessionDeps, keyof CoreDeps>>().toEqualTypeOf<'now'>()
  expectTypeOf<Extract<keyof RemovalDeps, 'now' | 'attachments'>>().toBeNever()
  expectTypeOf<Extract<keyof CoreDeps['host'], keyof HostPresencePort>>().toBeNever()
  type Remove = 'removeDir' | 'removeFile'
  expectTypeOf<Extract<keyof CoreDeps['fs'], Remove>>().toBeNever()
  expectTypeOf<Extract<keyof DeleteSessionDeps['fs'], Remove>>().toBeNever()
  expectTypeOf<Remove>().toExtend<keyof RemovalDeps['fs']>()
  expectTypeOf<Remove>().toExtend<keyof DeleteDeps['fs']>()
})

it('deps 切片的收窄是运行期事实：core 没有删除能力与时钟', () => {
  const { deps } = createFakeDeps()
  const slices = slicesOf(deps)
  expect(slices.core).not.toHaveProperty('now')
  expect(slices.core).not.toHaveProperty('attachments')
  expect(slices.core.fs).not.toHaveProperty('removeDir')
  expect(slices.core.fs).not.toHaveProperty('removeFile')
  // 名单是收窄的唯一依据：运行期带的方法**恰好**是 `FS_CORE_METHODS` 那一串，
  // 多给一格就是类型上说得通、盘上却递出了能力。
  expect(Object.keys(slices.core.fs).sort()).toEqual([...FS_CORE_METHODS].sort())
  expect(slices.core.config).toBe(deps.config)
  expect(slices.attachment.attachments).toBe(deps.attachments)
  expect(slices.removal).not.toHaveProperty('now')
  expect(slices.removal.fs).toHaveProperty('removeDir')
  expect(slices.removal.fs).toHaveProperty('removeFile')
  // `removal` 也是**现切**的一片：恰好是基础面 + 删除能力，不是整颗 `full.fs`。
  expect(Object.keys(slices.removal.fs).sort()).toEqual([...FS_CORE_METHODS, ...FS_REMOVAL_METHODS].sort())
  expect(slices.removal.fs).not.toBe(deps.fs)
  expect(slices.full).toBe(deps)
})

it('核心切片必带检索 worker 面：收窄时丢掉会让 /search 静默退回同步', () => {
  const scan = {
    scan: async () => ({ kind: 'hits' as const, lastHitIndex: -1, hits: [], hasMore: false }),
    dispose: () => {},
  }
  const { deps } = createFakeDeps({ searchScan: scan })
  expect(slicesOf(deps).core.searchScan).toBe(scan)
  // 缺省替身也必须在：测试不造 worker 时走的就是它（落主线程同步扫描），而不是一颗 undefined。
  expect(slicesOf(createFakeDeps().deps).core.searchScan).toBeDefined()
})

it('装配出的在场能力包含全部公开方法，只有这些方法仍不能冒充已盖章的实现', () => {
  const { deps } = createFakeDeps()
  const methods = [
    'announceRemovedMany',
    'announceRestored',
    'evictOnly',
    'flushPersistenceChanges',
    'memberBack',
    'memberGone',
    'recordPersistenceChange',
  ] as const
  type PublicMethod = Extract<keyof PresenceCapability, string>
  expectTypeOf<(typeof methods)[number]>().toEqualTypeOf<PublicMethod>()
  expect(Object.keys(deps.presence).sort()).toEqual(methods)
  // @ts-expect-error 合齐所有公开方法也缺少 createMemberPresence 的品牌键
  expectTypeOf<Pick<PresenceCapability, PublicMethod>>().toExtend<PresenceCapability>()
})
