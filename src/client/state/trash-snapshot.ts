/**
 * 场景内保留上一份成功的清单、选中项和有界详情缓存，供面板重新挂载时绘制首帧。
 * 同一目录名可重复入站。组变化时通知读者作废请求，防止迟到的详情覆盖新版本。
 */
import { writeDetail } from './detail-ledger.js'
import type { TrashDetailLike, TrashEntryLike } from '../api/remote.js'

/** 快照的形状：只搬清册/详情线上已有的只读事实，不带时间戳或"读了几次"这类读数。 */
export interface TrashSnapshot {
  readonly rows: readonly TrashEntryLike[]
  readonly selectedId: string | null
  readonly details: ReadonlyMap<string, TrashDetailLike>
}

/** 目录 id 可能在同一秒重用。除了服务端的组版本，也核对摘要，避免旧读数配上新标题。 */
export function sameTrashGroup(previous: TrashEntryLike, current: TrashEntryLike | undefined): boolean {
  if (previous === current) return true
  return (
    current !== undefined &&
    previous.purgeRevision !== null &&
    previous.purgeRevision === current.purgeRevision &&
    previous.deletedAt === current.deletedAt &&
    previous.sizeBytes === current.sizeBytes &&
    previous.title === current.title
  )
}

/** 一台首帧快照 + 详情账本：意图名与可观察规则住类型，实例互不串味。 */
export interface TrashSnapshotScene {
  /** 读当前快照；没有（或已 clear）⇒ null。只在挂载首帧读一次，不做订阅。 */
  read(): TrashSnapshot | null
  /** 读一条已成功读到的详情：详情账本的唯一读口，清单快照是否存在不影响它。 */
  readDetail(entryId: string): TrashDetailLike | undefined
  /** 写入一份**成功**的清单读数：复制数组、按上一份清单修剪详情账本，选中行不在了就置空。 */
  reloadSucceeded(rows: readonly TrashEntryLike[]): void
  /** 对账发现离站或换代时，同步取消在途读，避免旧响应重新写回。 */
  onInvalidated(listener: (ids: ReadonlySet<string>) => void): () => void
  /** 记下选中行；没有清单快照时无处可挂，直接忽略。 */
  noteSelection(entryId: string | null): void
  /** 子会话可能来自搜索，父详情中不一定有它的摘要。 */
  trackChild(parentId: string, childId: string): void
  /** 记下一条成功读到的详情（写时复制）；失败不写。 */
  writeDetail(entryId: string, detail: TrashDetailLike): void
  /** 丢掉一条详情（恢复 / 彻底删除成功、或那一条的读数失败）。 */
  rowGone(entryId: string): void
  /** 按写动作的成功名单丢一组详情。 */
  writeSucceeded(entryIds: readonly string[]): void
  /** 丢掉整份快照与详情账本：清单读失败、清空失败，以及测试/HMR 复位。 */
  reloadFailed(): void
  /** 只丢详情账本，清单快照原样留着：清空回收站**成功**后走这一条。 */
  emptiedTrash(): void
  /** 场景收场：与 `reloadFailed` 同一条（快照/账本没有额外的在飞票要作废）。 */
  reset(): void
}

export function createTrashSnapshotScene(): TrashSnapshotScene {
  let snapshot: TrashSnapshot | null = null
  let details: Map<string, TrashDetailLike> = new Map()

  const invalidated = new Set<(ids: ReadonlySet<string>) => void>()
  // 父详情可能先于孩子被淘汰。只跟踪实际访问过的孩子，随组版本一起清除。
  const children = new Map<string, Set<string>>()
  function invalidate(entryIds: Iterable<string>) {
    const stale = new Set(entryIds)
    if (!stale.size) return
    for (const id of stale) {
      for (const child of children.get(id) ?? []) stale.add(child)
      children.delete(id)
    }
    const next = new Map(details)
    for (const id of stale) next.delete(id)
    details = next
    if (snapshot) snapshot = { ...snapshot, details }
    for (const listener of invalidated) listener(stale)
  }
  const scene: TrashSnapshotScene = {
    onInvalidated(listener) {
      invalidated.add(listener)
      return () => {
        invalidated.delete(listener)
      }
    },
    read: (): TrashSnapshot | null => snapshot,
    readDetail: (entryId: string): TrashDetailLike | undefined => details.get(entryId),
    reloadSucceeded(rows: readonly TrashEntryLike[]): void {
      const current = new Map(rows.map((row) => [row.id, row]))
      const stale = (snapshot?.rows ?? []).filter((row) => !sameTrashGroup(row, current.get(row.id)))
      invalidate(stale.map((row) => row.id))
      const selectedId = snapshot?.selectedId ?? null
      snapshot = {
        rows: [...rows],
        selectedId: selectedId !== null && current.has(selectedId) ? selectedId : null,
        details,
      }
    },
    noteSelection(entryId: string | null): void {
      if (snapshot === null) return
      snapshot = { ...snapshot, selectedId: entryId }
    },
    trackChild(parentId, childId) {
      const group = children.get(parentId)
      if (group) group.add(childId)
      else children.set(parentId, new Set([childId]))
    },
    writeDetail(entryId: string, detail: TrashDetailLike): void {
      const next = new Map(details)
      writeDetail(next, entryId, detail)
      details = next
      if (snapshot !== null) snapshot = { ...snapshot, details }
    },
    rowGone(entryId: string): void {
      if (!details.has(entryId)) return
      const next = new Map(details)
      next.delete(entryId)
      details = next
      if (snapshot !== null) snapshot = { ...snapshot, details }
    },
    writeSucceeded: invalidate,
    reloadFailed(): void {
      const ids = new Set([...(snapshot?.rows.map((row) => row.id) ?? []), ...details.keys(), ...children.keys()])
      snapshot = null
      invalidate(ids)
    },
    emptiedTrash(): void {
      invalidate([...details.keys(), ...children.keys()])
    },
    reset(): void {
      scene.reloadFailed()
    },
  }
  return scene
}
