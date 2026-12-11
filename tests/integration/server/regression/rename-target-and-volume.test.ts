/**
 * 目录搬迁回归。事故 2026-11-05（v0.6.1）：Linux 的 rename 会静默替换**空目录**（Windows 不会），
 * 目标已存在时照搬 = 数据消失；跨卷搬移需要明确失败而不是偷偷改成复制。判据：目标在就拒绝、跨卷说清楚、源不动。
 */
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFsPort } from '../../../../src/server/adapters/ports/fs-port.js'

const fsPort = createFsPort()
const created: string[] = []

async function scratch(prefix: string, base: string = tmpdir()): Promise<string> {
  const dir = await mkdtemp(join(base, prefix))
  created.push(dir)
  return dir
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true })
})

describe('FsPort.rename · 目标存在与跨卷', () => {
  // 2026-11-05 · Linux rename 静默替换空目录 → 数据消失；判据：目标已在就拒绝、源与目标都原样。
  it('目标已存在（空目录）⇒ 拒绝覆盖，源与目标都原样', async () => {
    const root = await scratch('sd-rename-')
    const from = join(root, 'from')
    const to = join(root, 'to')
    await mkdir(from)
    await mkdir(to)
    await writeFile(join(from, 'session.v4.jsonl.zstd'), 'payload')

    await expect(fsPort.rename(from, to)).rejects.toThrow(/目标已存在/)
    expect(await exists(join(from, 'session.v4.jsonl.zstd'))).toBe(true)
    expect(await exists(join(to, 'session.v4.jsonl.zstd'))).toBe(false)
  })

  // 2026-11-05 · 目标检查不能把正常搬移也拒掉；判据：目标不存在时源消失、目标出现在新位置。
  it('目标不存在 ⇒ 正常搬：源消失、目标出现在新位置', async () => {
    const root = await scratch('sd-rename-')
    const from = join(root, 'from')
    const to = join(root, 'to')
    await mkdir(from)
    await writeFile(join(from, 'payload.txt'), 'x')

    await fsPort.rename(from, to)
    expect(await exists(from)).toBe(false)
    expect(await exists(join(to, 'payload.txt'))).toBe(true)
  })

  // /dev/shm 与 tmpdir 通常是两个挂载点；同一文件系统时这条用例跳过（判据就在这两行里）。
  const crossVolume = (() => {
    try {
      return statSync(tmpdir()).dev !== statSync('/dev/shm').dev
    } catch {
      return false
    }
  })()

  // 2026-11-05 · 跨卷搬移被静默改成复制 / 半途而废；判据：明确报「需在同一卷」、源仍在、目标不出现。
  it.skipIf(!crossVolume)('跨卷搬移 ⇒ 明确报「需在同一卷」，源仍在、目标不出现', async () => {
    const fromRoot = await scratch('sd-rename-', tmpdir())
    const toRoot = await scratch('sd-rename-', '/dev/shm')
    const from = join(fromRoot, 'from')
    const to = join(toRoot, 'to')
    await mkdir(from)
    await writeFile(join(from, 'payload.txt'), 'x')

    await expect(fsPort.rename(from, to)).rejects.toThrow(/跨文件系统/)
    expect(await exists(join(from, 'payload.txt'))).toBe(true)
    expect(await exists(to)).toBe(false)
  })
})
