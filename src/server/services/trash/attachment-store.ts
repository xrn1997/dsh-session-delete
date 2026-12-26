/**
 * 附件库的对象枚举与普通文件名别名。只读；删除能力由调用方自己的 fs 面提供。
 * 目录形状取自宿主 0.2.2-rc.2 与 0.3.0-rc.4 的 `dsh-attachment-local`：
 *   objects/<2hex>/<64hex>、file-objects/<2hex>/<64hex>、files/<2hex>/<64hex>/<name>。
 */
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import type { FsReferenceScanPort } from '../../adapters/ports/fs-port.js'
import { mapLimit } from '../domain/map-limit.js'
import { attachmentPathOf, fileAliasDirOf, isMissing, type AttachmentKind } from './attachment-refs.js'

export interface AttachmentStoreDeps {
  readonly fs: Pick<
    FsReferenceScanPort,
    'exists' | 'listFiles' | 'listDirs' | 'statFile' | 'realpath' | 'verifyFileAlias'
  >
  readonly home: string
}

const HEX2 = /^[0-9a-f]{2}$/u
const HEX64 = /^[0-9a-f]{64}$/u

/** 附件库与请求图片缓存共用的 `<2hex>/<64hex>` 两级前缀遍历（有界并发 16，并校验根与前缀目录都在真实位置）。 */
export async function walkHexBuckets<T>(
  deps: { readonly fs: Pick<FsReferenceScanPort, 'exists' | 'listDirs' | 'realpath'>; readonly home: string },
  root: string,
  visitPrefix: (prefixDir: string, prefix: string) => Promise<T>,
): Promise<T[]> {
  if (!(await deps.fs.exists(root))) return []
  await assertStorePath(deps, root)
  const prefixes = (await deps.fs.listDirs(root)).filter((prefix) => HEX2.test(prefix))
  return await mapLimit(prefixes, 16, async (prefix) => {
    const dir = `${root}/${prefix}`
    await assertStorePath(deps, dir)
    return await visitPrefix(dir, prefix)
  })
}

export function isMatchingHex64(name: string, prefix: string): boolean {
  return HEX64.test(name) && name.startsWith(prefix)
}

/** home 本身可被重定向；其下的对象、别名和请求缓存必须位于推导出的真实位置。
 *  listDirs 为会话扫描跟随软链，不能据此判定附件目录也可安全删除。 */
export async function assertStorePath(
  deps: { readonly fs: Pick<FsReferenceScanPort, 'realpath'>; readonly home: string },
  path: string,
): Promise<void> {
  const local = relative(deps.home, path)
  if (!local || isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)) {
    throw new Error(`附件路径越界：${path}`)
  }
  const actual = await deps.fs.realpath(path)
  const expected = resolve(await deps.fs.realpath(deps.home), local)
  if (relative(expected, actual) !== '') throw new Error(`附件路径被重定向：${path}`)
}

function objectRootOf(home: string, kind: AttachmentKind): string {
  return `${home}/attachments/v1/${kind === 'image' ? 'objects' : 'file-objects'}`
}

/** 枚举一个 store 下规范形状的对象 id（`objects/` 或 `file-objects/`）；不存在的根回空表。 */
export async function listAttachmentObjectIds(deps: AttachmentStoreDeps, kind: AttachmentKind): Promise<string[]> {
  const parts = await walkHexBuckets(deps, objectRootOf(deps.home, kind), async (dir, prefix) => {
    const files = await deps.fs.listFiles(dir)
    const ids: string[] = []
    for (const name of files) {
      if (isMatchingHex64(name, prefix)) ids.push(`sha256:${name}`)
    }
    return ids
  })
  return parts.flat()
}

/** 包含普通文件名别名的所有 id，包括对象本身已经不在的残留。 */
export async function listFileAliasIds(deps: AttachmentStoreDeps): Promise<string[]> {
  const parts = await walkHexBuckets(deps, `${deps.home}/attachments/v1/files`, async (dir, prefix) => {
    const buckets = await deps.fs.listDirs(dir)
    const out: string[] = []
    for (const name of buckets) {
      if (!isMatchingHex64(name, prefix)) continue
      const aliasDir = `${dir}/${name}`
      await assertStorePath(deps, aliasDir)
      if ((await deps.fs.listFiles(aliasDir)).length > 0) out.push(`sha256:${name}`)
    }
    return out
  })
  return parts.flat()
}

/** 普通文件附件的全部文件名别名路径；别名目录缺席 = 没有别名，读盘失败 = `unreadable`。 */
export async function listFileAliasPaths(
  deps: AttachmentStoreDeps,
  id: string,
): Promise<{ readonly paths: readonly string[]; readonly unreadable?: string }> {
  try {
    const dir = fileAliasDirOf(deps.home, id)
    if (!(await deps.fs.exists(dir))) return { paths: [] }
    await assertStorePath(deps, dir)
    const names = await deps.fs.listFiles(dir)
    const paths = names.map((name) => `${dir}/${name}`)
    const object = attachmentPathOf(deps.home, 'file', id)
    for (const alias of paths) await deps.fs.verifyFileAlias(alias, object, id.slice('sha256:'.length))
    return { paths }
  } catch (error) {
    return { paths: [], unreadable: String(error) }
  }
}

/** 单条附件对象的路径与实测字节：图片只有对象；普通文件始终枚举文件名别名（同时确认别名目录可读），
 *  对象缺席时允许只靠别名存活。别名首个叶名回给维护报告做预览 / 下载名。 */
export async function probeAttachmentObject(
  deps: AttachmentStoreDeps,
  kind: AttachmentKind,
  id: string,
): Promise<{ readonly path: string; readonly bytes: number; readonly name?: string }> {
  const path = attachmentPathOf(deps.home, kind, id)
  let bytes: number | undefined
  try {
    await assertStorePath(deps, path)
    bytes = (await deps.fs.statFile(path)).size
  } catch (error) {
    if (kind !== 'file' || !isMissing(error)) throw error
  }
  if (kind === 'image') {
    if (bytes === undefined) throw new Error(`附件对象不存在：${id}`)
    return { path, bytes }
  }
  const aliases = await listFileAliasPaths(deps, id)
  if (aliases.unreadable !== undefined) throw new Error(aliases.unreadable)
  const first = aliases.paths[0]
  if (bytes === undefined) {
    if (first === undefined) throw Object.assign(new Error(`附件对象不存在：${id}`), { code: 'ENOENT' })
    bytes = (await deps.fs.statFile(first)).size
  }
  return { path, bytes, ...(first === undefined ? {} : { name: basename(first) }) }
}
