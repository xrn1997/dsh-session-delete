/**
 * 浏览器半的**第二个 adapter**：一份实现 `SessionDeleteRemote` 的内存假件。
 *
 * 缺省行为与有状态迁移来自 `tests/support/memory-remote.ts`（与 E2E 共用、零 vitest 依赖）；
 * 这里只把它自动包成逐方法的 `vi.fn` spy（所有实参原样转发，不再吞掉尾部参数），并保留
 * `RemoteOutcome` 的直接构造器与 `applyDeps`。
 */
import { vi } from 'vitest'
import {
  type ArchiveDetailLike,
  type OneShotDeps,
  type RemoteOutcome,
  type SessionDeleteRemote,
  type TrashDetailLike,
  type TrashEntryLike,
} from '../../../src/client/api/remote.js'
import type { ApplyOutcome, WriteProgressWire } from '../../../src/shared/wire.js'
import type { ApplyAction } from '../../../src/shared/routes.js'
import { createMemoryRemote, remoteOk, type MemoryRemoteOptions } from '../../support/memory-remote.js'
import type { Mocked } from '../../support/mocked.js'

export { remoteFail, remoteOk, outcomeOf } from '../../support/memory-remote.js'
export { archiveDetailOf, trashDetailOf } from '../../support/memory-remote.js'

export type { TrashDetailLike, ArchiveDetailLike }

/** 成功支：操作本来该给的值 → 通道的落地面。 */
export function listOk(rows: TrashEntryLike[], revision = 'l'.repeat(43)) {
  return remoteOk({ rows, revision: rows.some((row) => row.purgeRevision === null) ? null : revision })
}

/** 唯一的假件类型：每个方法一枚可断言的 `vi.fn`，交回 `Promise<RemoteOutcome<T>>`（与生产同形）。 */
export type FakeRemote = Mocked<SessionDeleteRemote>

/** 只注入写入结果，进度默认空闲。 */
export function applyDeps(
  applyOutcomes: (action: ApplyAction, ids: readonly string[]) => Promise<RemoteOutcome<ApplyOutcome[]>>,
): OneShotDeps {
  return { applyOutcomes, progress: async () => remoteOk<WriteProgressWire>({ status: 'idle' }) }
}

/** 自动生成不丢参数的 spy 适配：每个方法都把原始实参原样转给缺省实现。 */
function spyDefaults(base: SessionDeleteRemote): FakeRemote {
  const spies: Record<string, unknown> = {}
  for (const key of Object.keys(base) as (keyof SessionDeleteRemote)[]) {
    const method = (base as unknown as Record<string, unknown>)[key] as (...args: unknown[]) => Promise<unknown>
    spies[key] = vi.fn((...args: unknown[]) => method(...args))
  }
  return spies as unknown as FakeRemote
}

/** 需要模拟其他标签页、清单换代或部分落盘的场景，在事件发生时替换 state 里的行。 */
export function createStatefulRemote(options?: MemoryRemoteOptions) {
  const { remote, state } = createMemoryRemote(options)
  return { deps: spyDefaults(remote), state }
}

/** 覆盖表与旧假件同形：每个方法一枚 `vi.fn`（参数与落地面类型与生产 interface 保持不变）。 */
export function createFakeRemote({
  memory,
  ...over
}: Partial<FakeRemote> & { memory?: MemoryRemoteOptions } = {}): FakeRemote {
  return { ...createStatefulRemote(memory).deps, ...over }
}
