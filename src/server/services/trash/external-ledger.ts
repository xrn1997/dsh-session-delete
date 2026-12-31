/**
 * DS-Bot delivery.js 的超长消息把全文托管在宿主 file-objects，历史通过 files[0]
 * 再读原文。只收账本明确记录的文件引用，不读私聊索引、OCR 或任意 JSON 中的摘要。
 * ledger.js 的 bookFile 对超长或特殊书名会改用 32 位十六进制文件名。
 */
import { z } from 'zod'
import { isAttachmentId, type AttachmentRefSets } from './attachment-refs.js'
import { type SafeSnapshot, UnsupportedExternalLayout } from '../../adapters/ports/safe-snapshot.js'

const record = z.object({
  files: z.unknown().optional(),
})
const fileRef = z.object({ id: z.string().refine(isAttachmentId) })
const decoder = new TextDecoder('utf-8', { fatal: true })
export async function addLedgerReferences(home: string, files: SafeSnapshot, refs: AttachmentRefSets): Promise<void> {
  try {
    const bot = await files.root(home, 'bot')
    if (!bot) return
    const ledger = await files.root(bot, 'ledger')
    if (!ledger) return
    for await (const entry of files.children(ledger)) {
      if (!entry.name.endsWith('.jsonl')) continue
      if (!/^[\w-]{1,160}\.jsonl$/u.test(entry.name)) throw new UnsupportedExternalLayout()
      const path = await files.observe(ledger, entry.name, 'file')
      const raw = await files.read(path)
      let start = 0
      while (start < raw.length) {
        const newline = raw.indexOf(10, start)
        const end = newline < 0 ? raw.length : newline
        if (end - start > 1024 * 1024) throw new UnsupportedExternalLayout()
        const line = decoder.decode(raw.subarray(start, end)).trim()
        start = end + 1
        if (!line) continue
        const row = record.parse(JSON.parse(line))
        if (row.files === undefined) continue
        if (!Array.isArray(row.files) || row.files.length > 256) throw new UnsupportedExternalLayout()
        for (const file of row.files) refs.files.add(fileRef.parse(file).id)
      }
    }
  } catch {
    throw new Error('DS-Bot 消息账本无法完整读取')
  }
}
