/** 检索、命中预览和详情子会话名兜底共用回收站日志定位与错误分类。 */
import type { FsPort } from '../../adapters/ports/fs-port.js'
import { pickSessionLog, readWholeSessionLog } from '../log/session-log.js'
import { trashDirOf, type TrashEntry } from './entry.js'

/** 三态结果：`unreadable` 与 `too-large` 是两条不同的用户可见事实（一个「坏了」、一个「太大」），不折成一条。 */
export type TrashLogRead =
  | { readonly ok: true; readonly raw: Buffer }
  | { readonly ok: false; readonly reason: 'unreadable' | 'too-large'; readonly cause?: unknown }

export interface TrashLogReadDeps {
  readonly fs: Pick<FsPort, 'listFiles' | 'statFile' | 'readFile'>
}

export async function readTrashLog(
  deps: TrashLogReadDeps,
  entry: Pick<TrashEntry, 'id'>,
  home: string,
  maxBytes?: number,
): Promise<TrashLogRead> {
  // 畸形清册 id（多段路径）也是「读不出」：本模块对调用方的契约是三态、不抛，
  // 否则详情的孩子名兜底会被一条坏行带崩整条父详情。
  let logPath: string
  try {
    const dir = trashDirOf(entry.id, home)
    const name = pickSessionLog(await deps.fs.listFiles(dir))
    if (name === undefined) return { ok: false, reason: 'unreadable' }
    logPath = `${dir}/${name}`
  } catch (cause) {
    return { ok: false, reason: 'unreadable', cause }
  }
  const read = await readWholeSessionLog(deps.fs, logPath, maxBytes)
  if (read.ok) return read
  if (read.kind === 'too-large') return { ok: false, reason: 'too-large' }
  return { ok: false, reason: 'unreadable', cause: read.cause }
}
