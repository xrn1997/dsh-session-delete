/**
 * 孤儿附件：对象还在，但任何引用源都不再引用它。
 */
import { failureText } from '../../../shared/failure-text.js'
import type { AttachmentCleanupWire } from '../../../shared/wire.js'
import { mapLimit } from '../domain/map-limit.js'
import { attachmentPathOf } from './attachment-refs.js'
import {
  remainingRefsFailClosed,
  type AttachmentReadDeps,
  type AttachmentRemovalDeps,
  type PlannedImageRemoval,
} from './attachment-scan.js'
import { removeUnreferencedImages, type ImageRemovalPlan } from './attachment-removal.js'

const OBJECT_PREFIX = /^[0-9a-f]{2}$/u
const OBJECT_NAME = /^[0-9a-f]{64}$/u

/**
 * 扫「当前没有任何引用源引用」的图片对象。引用侧与删除计划共用同一条判据（活动会话 + 全部 `session-trash` 目录 + `storages/cache` JSON）：
 * 任何一处读不出 ⇒ 整份报告跳过（fail closed），绝不把"读不出"折成"没有引用"。候选侧只认 `attachments/v1/objects` 下 `<2 hex>/<64 hex>`
 * 这一种真实形状：`file-objects` / `tmp` / `v2` / `cache` 与非规范名字一律不进候选——清理只处理 `.dsh` 内的图片副本。
 * 对象列表或 stat 读不出同样整份跳过：报告宁可失败，也不给一份"少算了一些"的清理计划。
 */
export async function scanOrphanImageAttachments(deps: AttachmentReadDeps): Promise<ImageRemovalPlan> {
  const scanned = await remainingRefsFailClosed(deps, [], '读不到引用源，无法判定孤儿附件')
  if (!scanned.ok)
    return {
      entries: [],
      bytes: 0,
      skipped: scanned.reason,
      skipReasons: [{ raw: scanned.reason, text: failureText('orphan-refs') }],
    }
  const remaining = scanned.refs

  const objectsRoot = `${deps.home}/attachments/v1/objects`
  const entries: PlannedImageRemoval[] = []
  let bytes = 0
  try {
    if (!(await deps.fs.exists(objectsRoot))) return { entries: [], bytes: 0 }
    const prefixes = (await deps.fs.listDirs(objectsRoot)).filter((prefix) => OBJECT_PREFIX.test(prefix))
    const perBucket = await mapLimit(prefixes, 16, async (prefix) => {
      const files = await deps.fs.listFiles(`${objectsRoot}/${prefix}`)
      const candidates: string[] = []
      for (const name of files) {
        // 名字必须与所在前缀目录同头，否则 `attachmentPathOf` 推导出来的不是这个文件的路径。
        if (!OBJECT_NAME.test(name) || !name.startsWith(prefix)) continue
        const id = `sha256:${name}`
        if (!remaining.ids.has(id)) candidates.push(id)
      }
      return mapLimit(candidates, 16, async (id): Promise<PlannedImageRemoval> => {
        const objectPath = attachmentPathOf(deps.home, 'image', id)
        const stat = await deps.fs.statFile(objectPath)
        return { id, path: objectPath, bytes: stat.size }
      })
    })
    for (const bucket of perBucket) {
      for (const item of bucket) {
        entries.push(item)
        bytes += item.bytes
      }
    }
  } catch (error) {
    const raw = `读不到附件对象列表，无法判定孤儿：${String(error)}`
    return { entries: [], bytes: 0, skipped: raw, skipReasons: [{ raw, text: failureText('orphan-objects') }] }
  }
  return { entries, bytes }
}

/** 清理时重新扫描全部对象（ADR-0021）。预览会截断，且预览后可能新增引用。扫描跳过时零删并返回原因。
 *  线上读数就 `AttachmentCleanupWire` 那三格（外加可选 `skipped`）：执行回执的 `failedIds` 是批尾的内部读数，不过线。 */
export async function cleanOrphanImageAttachments(deps: AttachmentRemovalDeps): Promise<AttachmentCleanupWire> {
  const candidates = await scanOrphanImageAttachments(deps)
  const { plan, run } = await removeUnreferencedImages(deps, candidates)
  if (plan.skipped !== undefined)
    return { removed: 0, freedBytes: 0, failed: 0, skipped: plan.skipped, skipReasons: plan.skipReasons }
  return { removed: run.removed, freedBytes: run.freedBytes, failed: run.failed }
}
