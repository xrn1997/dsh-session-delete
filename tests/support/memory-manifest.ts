import type { ManifestPort } from '../../src/server/services/trash/manifest.js'
import type { TrashEntry } from '../../src/server/services/trash/entry.js'

/** 测试用的 raw 清册端口：内存实现，让 ledger、对账与详情读面都不必挂宿主 storage 域。
 *  产品侧的绑定只有 `src/server/services/trash/manifest.ts` 的 `createHostStorageManifest` 那一条。
 *  批内落的两次写走**端口上的** `removeMany` / `addMany`（与生产同一道面）：测试可以在端口上注入失败。 */
export function createMemoryManifest(seed: TrashEntry[] = []): ManifestPort {
  const rows = new Map<string, TrashEntry>(seed.map((e) => [e.id, e]))
  const sorted = (): TrashEntry[] => [...rows.values()].sort((a, b) => b.deletedAt - a.deletedAt)
  const port: ManifestPort = {
    async list() {
      return sorted()
    },
    async add(e) {
      rows.set(e.id, e)
    },
    async addMany(entries) {
      for (const entry of entries) rows.set(entry.id, entry)
    },
    async remove(id) {
      rows.delete(id)
    },
    async removeMany(ids) {
      for (const id of ids) rows.delete(id)
    },
    beginBatch() {
      const pending = new Map<string, TrashEntry>()
      const removes = new Set<string>()
      const committed: string[] = []
      return {
        async add(entry) {
          removes.delete(entry.id)
          pending.set(entry.id, entry)
        },
        async remove(id) {
          if (!pending.delete(id)) removes.add(id)
        },
        async discard(id) {
          if (pending.delete(id)) return
          if (removes.delete(id)) return
          rows.delete(id)
        },
        async flush() {
          const drains = [...removes]
          const adds = [...pending.values()]
          removes.clear()
          pending.clear()
          if (drains.length > 0) {
            await port.removeMany(drains)
            committed.push(...drains)
          }
          if (adds.length > 0) await port.addMany(adds)
        },
        takeCommittedRemoves() {
          return committed.splice(0)
        },
      }
    },
  }
  return port
}
/** 让一次批内摘除在 flush 时失败：`shouldFail` 命中任一条缓冲 id 即整批失败。
 *  批的失败面是整份计划（一次落盘），注入点因此是 flush，而不是某一行。 */
export function failBatchRemove(manifest: ManifestPort, shouldFail: (id: string) => boolean, message = 'boom'): void {
  const begin = manifest.beginBatch.bind(manifest)
  manifest.beginBatch = () => {
    const batch = begin()
    let hit = false
    return {
      ...batch,
      async remove(id: string) {
        if (shouldFail(id)) hit = true
        await batch.remove(id)
      },
      async flush() {
        if (hit) throw new Error(message)
        await batch.flush()
      },
    }
  }
}
