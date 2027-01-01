import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { createFsPort, NotDirectoryError } from '../../../../src/server/adapters/ports/fs-port.js'
import { PendingRemoval, removalStorage } from '../../../../src/server/adapters/ports/removal-residue.js'

const temps: string[] = []
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop() as string, { recursive: true, force: true })
})

it('改名后的身份核验失败按待清理残留回报，原件已移入同身份残留目录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dshdel-'))
  temps.push(home)
  const fs = createFsPort()
  const dir = join(home, 'session-trash', 'entry')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'log'), 'x')
  const identity = await fs.dirIdentity(dir)
  if (identity === undefined) throw new Error('缺少目录身份')
  const storage = removalStorage(async (path) => {
    if (path.includes('.dsd-purge-v1-')) throw new Error('EIO')
    return fs.dirIdentity(path)
  })

  await expect(storage.removeDir(dir, { home, identity })).rejects.toBeInstanceOf(PendingRemoval)

  expect(await fs.exists(dir)).toBe(false)
  const parked = (await fs.listDirs(join(home, 'session-trash'))).filter((name) => name.startsWith('.dsd-purge-v1-'))
  expect(parked).toHaveLength(1)
  expect(await fs.dirIdentity(join(home, 'session-trash', parked[0] ?? ''))).toBe(identity)
})

it('改名窗口内被替换为普通文件时还原回原路径，不按待清理残留回报也不删除替代文件', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dshdel-'))
  temps.push(home)
  const fs = createFsPort()
  const dir = join(home, 'session-trash', 'entry')
  await mkdir(dir, { recursive: true })
  const identity = await fs.dirIdentity(dir)
  if (identity === undefined) throw new Error('缺少目录身份')
  let swapped = false
  const storage = removalStorage(async (path) => {
    if (path === dir && !swapped) {
      swapped = true
      await rm(dir, { recursive: true, force: true })
      await writeFile(dir, 'foreign-file')
      return identity
    }
    return fs.dirIdentity(path)
  })

  const error = await storage.removeDir(dir, { home, identity }).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(PendingRemoval)
  expect(await readFile(dir, 'utf8')).toBe('foreign-file')
  await expect(fs.dirIdentity(dir)).rejects.toBeInstanceOf(NotDirectoryError)
})

it('拒绝删除回收站与 sessions 项目目录之外的路径', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dshdel-'))
  temps.push(home)
  const fs = createFsPort()
  const outside = join(home, 'other', 'dir')
  await mkdir(outside, { recursive: true })
  const identity = await fs.dirIdentity(outside)
  if (identity === undefined) throw new Error('缺少目录身份')

  await expect(fs.removeDir(outside, { home, identity })).rejects.toThrow('拒绝删除未知来源的目录')
  expect(await fs.exists(outside)).toBe(true)
})
