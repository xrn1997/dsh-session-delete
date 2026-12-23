/**
 * 附件派生缓存：宿主为模型请求生成的 `cache/attachments/request-images/<2hex>/<hash>`。
 * 它是纯派生数据（可从附件对象重建），宿主没有删除 API；目录形状在支持窗口内一致：
 * `dsh-attachment-local` 0.2.2-rc.2（request-image-v6）与 0.3.0-rc.4（request-image-v7）。
 */
import type { FsReferenceScanPort, FsReferenceScanRemovalPort } from '../../adapters/ports/fs-port.js'
import { mapLimit } from '../domain/map-limit.js'
import { isMissing } from './attachment-refs.js'
import { assertStorePath } from './attachment-store.js'

export interface RequestImageCacheDeps {
  readonly fs: Pick<FsReferenceScanPort, 'exists' | 'listDirs' | 'listFiles' | 'statFile' | 'realpath'>
  readonly home: string
}

export interface RequestImageCacheCleanupDeps extends RequestImageCacheDeps {
  readonly fs: RequestImageCacheDeps['fs'] & Pick<FsReferenceScanRemovalPort, 'removeFile'>
}

export interface RequestImageCacheStats {
  readonly files: number
  readonly bytes: number
}

export interface RequestImageCacheCleanup {
  readonly removed: number
  readonly freedBytes: number
  readonly failed: number
}

const HEX2 = /^[0-9a-f]{2}$/u
const HEX64 = /^[0-9a-f]{64}$/u

/** 请求图片缓存的唯一根；只走 `$DSH_HOME/cache/attachments/request-images`，不碰 `cache/` 下其他内容。 */
export function requestImageCacheRootOf(home: string): string {
  return `${home}/cache/attachments/request-images`
}

interface CacheFile {
  readonly path: string
  readonly bytes: number
}

interface CacheListing {
  readonly files: readonly CacheFile[]
  /** 文件仍在但 stat 读不出的件数；ENOENT 只当它在扫描中消失，不算失败。 */
  readonly unreadable: number
}

/** 只认宿主最终缓存文件的规范形状；`.tmp`（写入中）与其他名字一律跳过，避免和宿主 rename 打架。 */
async function listCacheFiles(deps: RequestImageCacheDeps): Promise<CacheListing> {
  const root = requestImageCacheRootOf(deps.home)
  if (!(await deps.fs.exists(root))) return { files: [], unreadable: 0 }
  await assertStorePath(deps, root)
  const prefixes = (await deps.fs.listDirs(root)).filter((name) => HEX2.test(name))
  const parts = await mapLimit(prefixes, 16, async (prefix) => {
    const dir = `${root}/${prefix}`
    await assertStorePath(deps, dir)
    const files = (await deps.fs.listFiles(dir)).filter((name) => HEX64.test(name) && name.startsWith(prefix))
    const out: CacheFile[] = []
    let unreadable = 0
    for (const name of files) {
      const path = `${dir}/${name}`
      try {
        await assertStorePath(deps, path)
        out.push({ path, bytes: (await deps.fs.statFile(path)).size })
      } catch (error) {
        if (isMissing(error)) continue
        unreadable += 1
        console.warn(`请求图片缓存读取失败：${path}`, error)
      }
    }
    return { files: out, unreadable }
  })
  return {
    files: parts.flatMap((part) => part.files),
    unreadable: parts.reduce((total, part) => total + part.unreadable, 0),
  }
}

export async function scanRequestImageCache(deps: RequestImageCacheDeps): Promise<RequestImageCacheStats> {
  const listing = await listCacheFiles(deps)
  if (listing.unreadable > 0) throw new Error(`请求图片缓存有 ${listing.unreadable} 个文件读不出`)
  return { files: listing.files.length, bytes: listing.files.reduce((total, file) => total + file.bytes, 0) }
}

/**
 * 整棵清掉最终缓存文件（保留目录与 `.tmp`，宿主读缓存见 ENOENT 会重新生成）。没有反向索引能知道某个 hash
 * 属于哪张图片，所以只能整体失效；这是纯性能代价，不丢数据。
 */
export async function clearRequestImageCache(deps: RequestImageCacheCleanupDeps): Promise<RequestImageCacheCleanup> {
  const listing = await listCacheFiles(deps)
  let removed = 0
  let freedBytes = 0
  let failed = listing.unreadable
  for (const file of listing.files) {
    try {
      await assertStorePath(deps, file.path)
      await deps.fs.removeFile(file.path)
      removed += 1
      freedBytes += file.bytes
    } catch (error) {
      if (isMissing(error)) continue
      failed += 1
      console.warn(`请求图片缓存清理失败：${file.path}`, error)
    }
  }
  return { removed, freedBytes, failed }
}
