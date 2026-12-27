import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { MAX_EXPORT_TOOL_CHARS } from '../../../src/server/services/trash/export-markdown.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { WIRE_VALUE_GUARDS } from '../../../src/shared/wire.js'
import { createWorld, okValue } from './support/api.js'
import { seedTrashDir, zstdFrame } from './support/world.js'

it.each([1, 2])('完整导出 · 工具参数和结果剩 %i 个 UTF-16 码元时，只保留完整表情', async (room) => {
  const w = await createWorld()
  onTestFinished(() => w.cleanup())
  const { dir, entryId } = await seedTrashDir(w.home, { sessionId: 'session-export' }, w.clock.value)
  const prefix = 'x'.repeat(MAX_EXPORT_TOOL_CHARS - room)
  const args = '"' + prefix.slice(1) + '😀末尾"'
  const result = { toolCallId: 'c', isError: false, content: [{ type: 'text', text: prefix + '😀末尾' }] }
  await appendFile(
    join(dir, 'session.v4.jsonl.zstd'),
    zstdFrame([
      JSON.stringify({ type: 'tool/call', seq: 1, time: 3, data: { callId: 'c', name: 'test', arguments: args } }),
      JSON.stringify({ type: 'tool/result', seq: 2, time: 4, data: { message: result } }),
    ]),
  )
  await w.list()
  const out = okValue(await w.request(ROUTES.export.path, { method: 'POST', body: { entryId, mode: 'full' } }))
  if (!WIRE_VALUE_GUARDS.export(out)) throw Error('invalid export')
  const downloaded = await new Blob([out.markdown]).text()
  expect(downloaded.includes('�')).toBe(false)
  expect(downloaded.match(/😀/gu) ?? []).toHaveLength(room === 2 ? 2 : 0)
  expect(downloaded).not.toContain('末尾')
  expect(downloaded).toContain('*(arguments truncated)*')
  expect(downloaded).toContain('*(result truncated)*')
  expect(out.truncated).toBe(false)
})
