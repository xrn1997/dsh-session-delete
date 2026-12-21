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
import { executeImageAttachmentRemoval, type ImageRemovalPlan } from './attachment-removal.js'

const OBJECT_PREFIX = /^[0-9a-f]{2}$/u
const OBJECT_NAME = /^[0-9a-f]{64}$/u

interface ImageObjectProbeBase {
  readonly id: string
  readonly path: string
}

type ImageObjectProbe =
  | (ImageObjectProbeBase & { readonly ok: true; readonly bytes: number })
  | (ImageObjectProbeBase & { readonly ok: false; readonly error: unknown })

function skippedClean(raw: string, code: 'orphan-objects' | 'orphan-refs'): AttachmentCleanupWire {
  return { removed: 0, freedBytes: 0, failed: 0, skipped: raw, skipReasons: [{ raw, text: failureText(code) }] }
}

/** 枚举合规图片对象 id；可选 `include` 在 stat 前先筛候选，报告路径不白量被引用的对象。 */
async function listImageObjectIds(deps: AttachmentReadDeps, include?: (id: string) => boolean): Promise<string[]> {
  const objectsRoot = `${deps.home}/attachments/v1/objects`
  if (!(await deps.fs.exists(objectsRoot))) return []
  const prefixes = (await deps.fs.listDirs(objectsRoot)).filter((prefix) => OBJECT_PREFIX.test(prefix))
  return await mapLimit(prefixes, 16, async (prefix) => {
    const files = await deps.fs.listFiles(`${objectsRoot}/${prefix}`)
    const ids: string[] = []
    for (const name of files) {
      // 名字必须与所在前缀目录同头，否则 `attachmentPathOf` 推导出来的不是这个文件的路径。
      if (!OBJECT_NAME.test(name) || !name.startsWith(prefix)) continue
      const id = `sha256:${name}`
      if (include !== undefined && !include(id)) continue
      ids.push(id)
    }
    return ids
  }).then((idsByPrefix) => idsByPrefix.flat())
}

/** 逐对象 stat（失败记在对象上而不是整批抛）；拍平前缀×对象两层为单层 16 路 stat，不叠成 256 并发。 */
async function probeImageObjects(
  deps: AttachmentReadDeps,
  include?: (id: string) => boolean,
): Promise<ImageObjectProbe[]> {
  const ids = await listImageObjectIds(deps, include)
  return await mapLimit(ids, 16, async (id): Promise<ImageObjectProbe> => {
    const objectPath = attachmentPathOf(deps.home, 'image', id)
    try {
      const stat = await deps.fs.statFile(objectPath)
      return { id, path: objectPath, ok: true, bytes: stat.size }
    } catch (error) {
      return { id, path: objectPath, ok: false, error }
    }
  })
}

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
  try {
    const probes = await probeImageObjects(deps, (id) => !remaining.ids.has(id))
    const entries: PlannedImageRemoval[] = []
    let bytes = 0
    for (const probe of probes) {
      if (!probe.ok) throw probe.error
      entries.push({ id: probe.id, path: probe.path, bytes: probe.bytes })
      bytes += probe.bytes
    }
    return { entries, bytes }
  } catch (error) {
    const raw = `读不到附件对象列表，无法判定孤儿：${String(error)}`
    return { entries: [], bytes: 0, skipped: raw, skipReasons: [{ raw, text: failureText('orphan-objects') }] }
  }
}

/** 清理时重新扫描全部对象（ADR-0021）。预览会截断，且预览后可能新增引用。扫描跳过时零删并返回原因。
 *  线上读数就 `AttachmentCleanupWire` 那三格（外加可选 `skipped`）：执行回执的 `failedIds` 是批尾的内部读数，不过线。
 *  fail-closed 口径不变（删前必做一次全量引用扫描）；把原「计划扫描 + 复核扫描」两趟全盘引用扫描合成一趟：
 *  先探测全部对象（含 stat，失败记在对象上），再把唯一一趟引用扫描当删除前最后一次准入——扫完到删除之间不再有 I/O 等待。
 *  被引用对象的 stat 失败不影响清理（它不在候选里）；未引用候选的 stat 失败仍整趟跳过。 */
export async function cleanOrphanImageAttachments(deps: AttachmentRemovalDeps): Promise<AttachmentCleanupWire> {
  let probes: ImageObjectProbe[]
  try {
    probes = await probeImageObjects(deps)
  } catch (error) {
    return skippedClean(`读不到附件对象列表，无法判定孤儿：${String(error)}`, 'orphan-objects')
  }
  const scanned = await remainingRefsFailClosed(deps, [], '读不到引用源，无法判定孤儿附件')
  if (!scanned.ok) return skippedClean(scanned.reason, 'orphan-refs')
  const entries: PlannedImageRemoval[] = []
  let bytes = 0
  for (const probe of probes) {
    if (scanned.refs.ids.has(probe.id)) continue
    if (!probe.ok) return skippedClean(`读不到附件对象列表，无法判定孤儿：${String(probe.error)}`, 'orphan-objects')
    entries.push({ id: probe.id, path: probe.path, bytes: probe.bytes })
    bytes += probe.bytes
  }
  const run = await executeImageAttachmentRemoval(deps, { entries, bytes })
  return { removed: run.removed, freedBytes: run.freedBytes, failed: run.failed }
}
