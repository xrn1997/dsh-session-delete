/**
 * 真临时目录的世界（Node 半集成用例的夹具）。
 *
 * 这里只做两件事：**在 `fs.mkdtemp` 出来的一棵真树上种会话 / 回收站 / 附件库**，以及把
 * 「一条会话的世界事实」写成可复用的形状。端口替身不在这里——宿主端口住
 * `tests/support/fake-deps.ts`（本仓第二个 adapter），`storageDomain` 是宿主服务，由
 * `tests/integration/server/support/api.ts` 用一份最小的内存域接上。
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import zlib from 'node:zlib'
import { attachmentPathOf } from '../../../../src/server/services/trash/attachments.js'
import {
  makeEntryId,
  sessionDirForId,
  sessionDirSegmentOf,
  trashDirOf,
  trashRootOf,
} from '../../../../src/server/services/trash/entry.js'

/** 宿主会话目录的项目目录段：fake host 的 `projectDirOf` 与盘上路径共用这一格。 */
export const PROJECT_DIR = '--p--'
/** header 里的 cwd（只作日志事实，不参与路径拼接）。 */
export const CWD = '/work/project'
/** fake host 的标题缺省值：一条会话的显示名在删除时「尽力」取。 */
export const TITLE = '会话标题'
/** fake host 的工作区缺省值。 */
export const WORKSPACE_ID = 'ws-1'

/** 会话目录里那代规范日志名（`pickSessionLog` 认它）。 */
const LOG_NAME = 'session.v4.jsonl.zstd'

export interface SessionSpec {
  readonly sessionId: string
  /** 盘上落点与宿主 `projectDirOf` 的项目目录名；缺省 {@link PROJECT_DIR}。 */
  readonly projectDir?: string | undefined
  /** header 的 cwd；`null` = 不写这一格（对账重建时 projectDir 落 `_no-cwd`）。 */
  readonly cwd?: string | null | undefined
  readonly createdAt?: number | undefined
  /** 日志正文里的一张图片引用（附件 id，如 `sha256:…`）。 */
  readonly images?: readonly string[] | undefined
  /** 日志正文里的普通文件附件引用（独占删除会连同 file-objects 与 files 别名一起清）。 */
  readonly files?: readonly { readonly id: string; readonly name: string }[] | undefined
  /** 正文文字（详情用例认它）；缺省一句固定中文。 */
  readonly text?: string | undefined
  readonly workspaceId?: string | null | undefined
  readonly archived?: boolean | undefined
  readonly live?: boolean | undefined
}

/** 一棵空的临时 `$DSH_HOME`。 */
export async function makeHome(): Promise<string> {
  return await mkdtemp(join(tmpdir(), 'dsh-session-delete-int-'))
}

/** 收场：整棵树删掉（用例自己的 home，删错也删不到仓外）。 */
export async function removeHome(home: string): Promise<void> {
  await rm(home, { recursive: true, force: true })
}

/** 附件 id 的稳定构造：同一 seed 永远同一个 `sha256:<64 hex>`。 */
export function imageIdOf(seed: string): string {
  return `sha256:${createHash('sha256').update(seed).digest('hex')}`
}

/** 会话在盘上的目录（真路径，不是 jest 环境里的伪造名）。 */
export function sessionDirOf(home: string, spec: Pick<SessionSpec, 'sessionId' | 'projectDir'>): string {
  return sessionDirForId(spec.projectDir ?? PROJECT_DIR, spec.sessionId, home)
}

export function trashRootOfHome(home: string): string {
  return trashRootOf(home)
}

/** 一条会话日志的记录集：header + 一条 user/message（可带图片引用）。 */
export function sessionLogLines(spec: SessionSpec): string[] {
  const createdAt = spec.createdAt ?? 1
  const header: Record<string, unknown> = {
    type: 'session',
    version: 4,
    id: spec.sessionId,
    createdAt,
    isSeeded: false,
    delegationDepth: 0,
    ...(spec.cwd === undefined ? { cwd: CWD } : spec.cwd === null ? {} : { cwd: spec.cwd }),
  }
  const content: unknown[] = [{ type: 'text', text: spec.text ?? '你好' }]
  for (const image of spec.images ?? []) {
    content.push({ type: 'image', attachment: { attachmentId: image, mediaType: 'image/png', bytes: 3 } })
  }
  for (const file of spec.files ?? []) {
    content.push({ type: 'file', attachment: { attachmentId: file.id, name: file.name, bytes: 9 } })
  }
  return [
    JSON.stringify(header),
    JSON.stringify({
      type: 'user/message',
      seq: 0,
      surfaceOp: 'append',
      time: createdAt + 1,
      data: { id: 'prompt-1', role: 'user', source: { kind: 'user' }, content },
    }),
  ]
}

/** 日志文本 → 一帧 zstd（多行一帧：`walkSessionLog` 按帧解压后按行切）。 */
export function zstdFrame(lines: readonly string[]): Buffer {
  return zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
}

/** 宿主按首帧单独读取会话头，后续每帧可以包含多条事件。 */
export function zstdSessionLog(lines: readonly string[]): Buffer {
  if (lines.length <= 1) return zstdFrame(lines)
  return Buffer.concat([zstdFrame(lines.slice(0, 1)), zstdFrame(lines.slice(1))])
}

async function writeSessionLog(dir: string, spec: SessionSpec): Promise<void> {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, LOG_NAME), zstdSessionLog(sessionLogLines(spec)))
}

/** 在 `sessions/<projectDir>/<段>/` 下种一条真会话：返回它的目录。 */
export async function seedSession(home: string, spec: SessionSpec): Promise<string> {
  const dir = sessionDirOf(home, spec)
  await writeSessionLog(dir, spec)
  return dir
}

/**
 * 在回收站里**手放一条目录但清册里没有行**（对账用例的世界初值）。
 * 条目 id 用生产算法从删除时刻算出来——目录名必须过 `parseEntryId`，否则对账按「认不出」跳过。
 */
export async function seedTrashDir(
  home: string,
  spec: SessionSpec,
  deletedAt: number,
): Promise<{ readonly dir: string; readonly entryId: string }> {
  const entryId = makeEntryId(deletedAt, sessionDirSegmentOf(spec.sessionId))
  const dir = trashDirOf(entryId, home)
  await writeSessionLog(dir, spec)
  return { dir, entryId }
}

/** 在附件库里种一张图片对象（`objects/<2 hex>/<64 hex>`）。 */
export async function seedImage(home: string, id: string, bytes = 3): Promise<string> {
  const target = attachmentPathOf(home, 'image', id)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, Buffer.alloc(bytes, 0x61))
  return target
}

/** 在任意路径写一个文件（父目录自动建）：`file-objects` / `v2` / `cache` / home 外的源文件都用它。 */
export async function seedFile(path: string, contents: string | Buffer = 'x'): Promise<string> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
  return path
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 目录下的名字（不递归）；目录不在回空表——断言里只关心「有没有」。 */
export async function namesIn(path: string): Promise<string[]> {
  try {
    return await readdir(path)
  } catch {
    return []
  }
}
