/** DS-Bot 把交接摘要独立存放。文件名按上游原始 ID 推导，不能套用宿主目录编码或去掉 session-。
 * https://github.com/Fei-Craft/DS-Bot/blob/e818174f1d48b06150989ee21239c2ed5bf05e66/ds-bot/src/host/store.js#L45-L59
 */
import { createHash } from 'node:crypto'
import { opendir } from 'node:fs/promises'
import { mapLimit } from '../../services/domain/map-limit.js'
import { directoryLookup, statIndex } from '../ports/safe-snapshot.js'

const folder = ['bot', 'segment-notes']

function noteName(id: string) {
  if (/^[a-z0-9_-]{1,120}$/u.test(id) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/u.test(id)) return id + '.md'
  return 'h.' + createHash('sha256').update(id).digest('hex').slice(0, 32) + '.md'
}

export interface SegmentNote {
  readonly id: string
  readonly path: string
  readonly stamp: string
  readonly size: number
}

/** 普通彻底删除没有摘要目录时不需要重读第三方清单。 */
export async function hasNotesDirectory(home: string) {
  return directoryLookup(home)(folder).then(
    () => true,
    () => false,
  )
}

/** 只在已知目录的一层内匹配精确文件名，不找旧别名，不读正文。枚举保证在大小写不敏感的系统上也不会命中同名变体。
 * 缺席的文件不入表，null 表示有同名条目但无法证明安全，整组不能给出清理预览。 */
export async function readSegmentNotes(home: string, ids: readonly string[], signal?: AbortSignal) {
  const notes = new Map<string, SegmentNote | null>()
  if (!ids.length) return notes
  const directory = directoryLookup(home)
  const names = new Map(ids.map((id) => [noteName(id), id]))
  if (names.size !== ids.length) return notes
  try {
    const found: string[] = []
    for await (const item of await opendir(await directory(folder))) {
      signal?.throwIfAborted()
      const id = names.get(item.name)
      if (id !== undefined) found.push(id)
    }
    await mapLimit(
      found,
      12,
      async (id) => {
        const file = await statIndex(directory, folder, noteName(id))
        notes.set(id, typeof file === 'string' ? null : { id, ...file })
      },
      signal ? { signal } : undefined,
    )
  } catch {
    signal?.throwIfAborted()
    notes.clear()
  }
  return notes
}

/** 每次删单文件前重走父目录、文件类型、独占链接和文件身份检查。 */
export async function verifySegmentNote(home: string, note: SegmentNote) {
  const file = await statIndex(directoryLookup(home), folder, noteName(note.id))
  return typeof file === 'object' && file.path === note.path && file.stamp === note.stamp
}
