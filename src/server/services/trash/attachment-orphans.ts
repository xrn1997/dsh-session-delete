/**
 * 孤儿附件：对象还在，但任何引用源都不再引用它。图片与普通文件（含仅剩文件名别名的情况）都在这里判定。
 */
import { failureText } from '../../../shared/failure-text.js'
import { ATTACHMENT_SKIPPED_SEPARATOR } from '../../../shared/wire-envelope.js'
import type { AttachmentCleanupWire } from '../../../shared/wire.js'
import { mapLimit } from '../domain/map-limit.js'
import { hasAttachmentRef, isMissing, type AttachmentKind } from './attachment-refs.js'
import { clearRequestImageCache } from './attachment-cache.js'
import { listAttachmentObjectIds, listFileAliasIds, probeAttachmentObject } from './attachment-store.js'
import {
  remainingRefsFailClosed,
  type AttachmentReadDeps,
  type AttachmentRemovalDeps,
  type PlannedAttachmentRemoval,
} from './attachment-scan.js'
import { executeAttachmentRemoval, type AttachmentRemovalPlan } from './attachment-removal.js'

function skippedClean(raw: string, code: 'orphan-objects' | 'orphan-refs'): AttachmentCleanupWire {
  return { removed: 0, freedBytes: 0, failed: 0, skipped: raw, skipReasons: [{ raw, text: failureText(code) }] }
}

interface AttachmentCandidate {
  readonly kind: AttachmentKind
  readonly id: string
}

/** 候选 = 图片对象 ∪ 普通文件对象 ∪ 只靠文件名别名存活的普通文件。 */
async function listOrphanCandidates(deps: AttachmentReadDeps): Promise<AttachmentCandidate[]> {
  const images = await listAttachmentObjectIds(deps, 'image')
  if (deps.attachmentScope === 'images') return images.map((id) => ({ kind: 'image', id }))
  const fileObjects = await listAttachmentObjectIds(deps, 'file')
  const fileAliases = await listFileAliasIds(deps)
  const files = [...new Set([...fileObjects, ...fileAliases])]
  return [
    ...images.map((id) => ({ kind: 'image' as const, id })),
    ...files.map((id) => ({ kind: 'file' as const, id })),
  ]
}

/**
 * 扫「当前没有任何引用源引用」的附件对象。引用侧与删除计划共用同一条判据（宿主当前会话语料含活体快照 +
 * 全部 `sessions/` 日志 + 全部 `session-trash` 目录；无会话语料读面的旧宿主才回退 storages/cache JSON）：
 * 任何一处读不出 ⇒ 整份报告跳过（fail closed），绝不把"读不出"折成"没有引用"。候选侧只认宿主的规范形状：
 * `objects/<2 hex>/<64 hex>`、`file-objects/<2 hex>/<64 hex>` 与 `files/<2 hex>/<64 hex>/<name>` 别名；
 * `tmp` / `v2` / `cache` 与非规范名字一律不进候选。
 * 对象列表或 stat / 别名枚举读不出同样整份跳过：报告宁可失败，也不给一份"少算了一些"的清理计划。
 */
export async function scanOrphanAttachments(deps: AttachmentReadDeps): Promise<AttachmentRemovalPlan> {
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
    const candidates = (await listOrphanCandidates(deps)).filter(
      (candidate) => !hasAttachmentRef(remaining.refs, candidate.kind, candidate.id),
    )
    const entries = await mapLimit(candidates, 16, async (candidate) => ({
      ...candidate,
      ...(await probeAttachmentObject(deps, candidate.kind, candidate.id)),
    }))
    const bytes = entries.reduce((total, entry) => total + entry.bytes, 0)
    return { entries, bytes }
  } catch (error) {
    const raw = `读不到附件对象列表，无法判定孤儿：${String(error)}`
    return { entries: [], bytes: 0, skipped: raw, skipReasons: [{ raw, text: failureText('orphan-objects') }] }
  }
}

/** 清理时重新扫描全部对象（ADR-0021）。预览会截断，且预览后可能新增引用。附件对象扫描跳过时零删并返回原因；
 *  请求图片缓存是纯派生数据，仍会整体失效。
 *  线上读数就 `AttachmentCleanupWire` 那三格（外加可选 `skipped`）：执行回执的 `failedKeys` 是批尾的内部读数，不过线。
 *  fail-closed 口径不变（删前必做一次全量引用扫描）；把原「计划扫描 + 复核扫描」两趟全盘引用扫描合成一趟：
 *  先探测全部候选（含 stat / 别名枚举，失败记在候选上），再扫描引用。执行时仍要核实路径与别名归属。
 *  被引用对象的探测失败不影响清理；未引用候选的探测失败仍整趟跳过。 */
async function cleanOrphanAttachmentObjects(deps: AttachmentRemovalDeps): Promise<AttachmentCleanupWire> {
  type Probe =
    | { readonly candidate: PlannedAttachmentRemoval; readonly ok: true }
    | { readonly candidate: AttachmentCandidate; readonly ok: false; readonly error: unknown }
  let probes: Probe[]
  try {
    const candidates = await listOrphanCandidates(deps)
    probes = await mapLimit(candidates, 16, async (candidate): Promise<Probe> => {
      try {
        const probed = await probeAttachmentObject(deps, candidate.kind, candidate.id)
        return { candidate: { ...candidate, ...probed }, ok: true }
      } catch (error) {
        return { candidate, ok: false, error }
      }
    })
  } catch (error) {
    return skippedClean(`读不到附件对象列表，无法判定孤儿：${String(error)}`, 'orphan-objects')
  }
  const scanned = await remainingRefsFailClosed(deps, [], '读不到引用源，无法判定孤儿附件')
  if (!scanned.ok) return skippedClean(scanned.reason, 'orphan-refs')
  const entries: PlannedAttachmentRemoval[] = []
  let bytes = 0
  for (const probe of probes) {
    if (hasAttachmentRef(scanned.refs.refs, probe.candidate.kind, probe.candidate.id)) continue
    if (!probe.ok) {
      if (isMissing(probe.error)) continue
      return skippedClean(`读不到附件对象列表，无法判定孤儿：${String(probe.error)}`, 'orphan-objects')
    }
    entries.push(probe.candidate)
    bytes += probe.candidate.bytes
  }
  const run = await executeAttachmentRemoval(deps, { entries, bytes })
  return { removed: run.removed, freedBytes: run.freedBytes, failed: run.failed }
}

/** 维护卡显式清理：孤儿附件对象清理之后，请求图片缓存也整体失效（纯派生、可重建、无反向索引）。
 *  即使孤儿附件这一半因为引用源读不出而跳过，缓存清理仍然安全并照常进行；计数并入同一份回执。 */
export async function cleanOrphanAttachments(deps: AttachmentRemovalDeps): Promise<AttachmentCleanupWire> {
  const result: AttachmentCleanupWire =
    deps.attachmentScope === 'cache-only'
      ? { removed: 0, freedBytes: 0, failed: 0 }
      : await cleanOrphanAttachmentObjects(deps)
  if (deps.attachmentScope === 'images') return result
  try {
    const cache = await clearRequestImageCache(deps)
    if (cache.failed > 0) console.warn(`请求图片缓存清理有 ${cache.failed} 个文件失败`)
    return {
      ...result,
      removed: result.removed + cache.removed,
      freedBytes: result.freedBytes + cache.freedBytes,
      failed: result.failed + cache.failed,
    }
  } catch (error) {
    console.warn('请求图片缓存清理失败', error)
    const raw = `请求图片缓存清理失败：${String(error)}`
    const skipped = result.skipped === undefined ? raw : `${result.skipped}${ATTACHMENT_SKIPPED_SEPARATOR}${raw}`
    const skipReasons = [...(result.skipReasons ?? []), { raw, text: failureText('orphan-cache') }]
    return { ...result, skipped, skipReasons }
  }
}
