import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFsPort } from '../../../../src/server/adapters/ports/fs-port.js'

const temps: string[] = []
afterEach(async () => {
  while (temps.length > 0) await rm(temps.pop() as string, { recursive: true, force: true })
})

describe('文件层端口', () => {
  it('exists 对不存在的路径返回 false，不抛错', async () => {
    expect(await createFsPort().exists('C:/definitely/not/here')).toBe(false)
  })

  it('exists 只把 ENOENT / ENOTDIR 当缺席：其它读错误照抛，不折成"没有"', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    temps.push(root)
    const fs = createFsPort()
    const file = join(root, 'a.txt')
    await writeFile(file, 'x')
    // ENOTDIR（路径中间那一截是文件）与 ENOENT 同判：都回答"这里没有"。
    expect(await fs.exists(join(file, 'child'))).toBe(false)
    // 其它错误（NUL 路径 ⇒ ERR_INVALID_ARG_VALUE）必须露出来：读不出不是缺席（ADR-0039）。
    await expect(fs.exists(join(root, 'bad\0name'))).rejects.toThrow()
  })

  // 权限错是这条判据真正要拦的那一类；Windows 上没有可移植的造法，POSIX 上非 root 才有意义。
  // 问的是**锁住的目录里面**：`stat` 自己那条路径只查祖先目录的搜索位，对 000 的目录本身照样回 true。
  it.runIf(process.platform !== 'win32')('exists 遇到 EACCES 抛错，不回 false', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    temps.push(root)
    const locked = join(root, 'locked')
    await mkdir(locked)
    await writeFile(join(locked, 'inside.txt'), 'x')
    await chmod(locked, 0o000)
    try {
      await expect(createFsPort().exists(join(locked, 'inside.txt'))).rejects.toThrow()
    } finally {
      await chmod(locked, 0o700)
    }
  })

  // 拒绝覆盖的判据与 `exists` 同源：目标读不出时不能当成"没有"去搬（ADR-0039）。
  it('rename 的目标读不出 ⇒ 拒绝搬移，源仍在', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    temps.push(root)
    const fs = createFsPort()
    const from = join(root, 'from')
    await mkdir(from)
    // NUL 路径的 `stat` 不是 ENOENT / ENOTDIR ⇒ 目标"读不出"，不是"不存在"。
    await expect(fs.rename(from, join(root, 'bad\0name'))).rejects.toThrow()
    expect(await fs.exists(from)).toBe(true)
  })

  it('sizeOfDir 累加目录内文件字节（多个文件 + 子目录）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    const d = join(root, 'd')
    await mkdir(d)
    const sub = join(d, 'sub')
    await mkdir(sub)
    const deep = join(sub, 'deep')
    await mkdir(deep)
    await writeFile(join(d, 'a'), 'hello') // 5
    await writeFile(join(d, 'b'), 'hi') // 2
    await writeFile(join(sub, 'c'), 'world!') // 6
    await writeFile(join(deep, 'e'), '1234567') // 7
    expect(await createFsPort().sizeOfDir(d)).toBe(20)
  })

  it('sizeOfDir 解构后照样能调（不依赖 this 绑定）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    const d = join(root, 'd')
    await mkdir(d)
    const sub = join(d, 'sub')
    await mkdir(sub)
    await writeFile(join(d, 'a'), 'hello') // 5
    await writeFile(join(sub, 'c'), 'world!') // 6
    const { sizeOfDir } = createFsPort()
    expect(await sizeOfDir(d)).toBe(11)
  })

  it('ensureDir 把不存在的多级路径建出来（首删时回收站目录还没有）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    const p = join(root, 'session-trash', '20260930T130500Z-session-abc')
    const fs = createFsPort()
    expect(await fs.exists(p)).toBe(false)
    await fs.ensureDir(p)
    expect(await fs.exists(p)).toBe(true)
  })

  it('listFiles 只列名字（不递归）、readFile 把字节原样交回——回收站详情要的那两样', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    const fs = createFsPort()
    await fs.ensureDir(join(root, 'session-trash', 'e1'))
    await writeFile(join(root, 'session-trash', 'e1', 'session.v4.jsonl.zstd'), 'bytes')
    await mkdir(join(root, 'session-trash', 'e1', 'nested'))
    // 目录里的顺序不保证（readdir 依文件系统给），所以只断言"就是这两项、不多不少、不递归"
    expect((await fs.listFiles(join(root, 'session-trash', 'e1'))).sort()).toEqual(['nested', 'session.v4.jsonl.zstd'])
    const raw = await fs.readFile(join(root, 'session-trash', 'e1', 'session.v4.jsonl.zstd'))
    expect(Buffer.isBuffer(raw) && raw.toString()).toBe('bytes')
  })

  // Linux 上 dotfiles 管理器/独立挂载盘常把项目或会话目录做成软链。Dirent 不跟随软链，
  // 旧实现把它们从引用扫描里整个漏掉 ⇒ 独占判断把仍被引用的图片当孤儿删掉（ADR-0020 红线）。
  it('listDirs 跟随指向目录的软链；指向文件与断链都不算目录', async (ctx) => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    temps.push(root)
    const fs = createFsPort()
    await mkdir(join(root, 'plain'))
    await mkdir(join(root, 'real-project'))
    await writeFile(join(root, 'a.txt'), 'x')
    const linkDir = async (target: string, link: string) => {
      try {
        await symlink(target, link, 'dir')
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code !== 'EPERM' && code !== 'EACCES') throw error
        // Windows 没有建软链的特权时，junction 同样是"指向目录的链接"（Dirent 照样 isSymbolicLink）
        if (process.platform !== 'win32') throw error
        await symlink(target, link, 'junction')
      }
    }
    try {
      await linkDir(join(root, 'real-project'), join(root, 'linked-project'))
    } catch {
      ctx.skip() // 两个平台都建不了链接的环境，这条验不了
      return
    }
    // 指向文件的软链与断链只在建得了的环境里造（Windows 无特权时造不出），造不出也照样验证"不当目录"
    await symlink(join(root, 'a.txt'), join(root, 'linked-file'), 'file').catch(() => {})
    await symlink(join(root, 'gone'), join(root, 'broken-link'), 'dir').catch(() => {})
    expect((await fs.listDirs(root)).sort()).toEqual(['linked-project', 'plain', 'real-project'])
    expect(await fs.realpath(join(root, 'linked-project'))).toBe(await fs.realpath(join(root, 'real-project')))
  })

  // 软链目标读得出还是读不出是两件事：断链可以当"没有"，权限/IO 读不出必须抛（ADR-0039）。
  // 旧实现把这条 stat 的所有错误都吞了，引用扫描会把读不出的目标当成"这里没有目录"，
  // 独占判断据此可能删掉仍被引用的副本。root 下 chmod 不生效，跳过。
  it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)(
    'listDirs 遇到软链目标 EACCES 抛错，不折成"没有目录"',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
      temps.push(root)
      const locked = join(root, 'locked')
      await mkdir(join(locked, 'target'), { recursive: true })
      await symlink(join(locked, 'target'), join(root, 'linked-project'), 'dir')
      await chmod(locked, 0o000)
      try {
        await expect(createFsPort().listDirs(root)).rejects.toThrow()
      } finally {
        await chmod(locked, 0o700)
      }
    },
  )

  it('rename 搬目录；目标已存在就拒绝——Linux 会静默替代空目录，两个平台必须一个语义', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dshdel-'))
    temps.push(root)
    const fs = createFsPort()
    await fs.ensureDir(join(root, 'sessions', 's1'))
    await writeFile(join(root, 'sessions', 's1', 'log'), 'bytes')
    await fs.ensureDir(join(root, 'session-trash'))
    await fs.rename(join(root, 'sessions', 's1'), join(root, 'session-trash', 'e1'))
    expect(await fs.exists(join(root, 'sessions', 's1'))).toBe(false)
    expect(await fs.exists(join(root, 'session-trash', 'e1', 'log'))).toBe(true)

    await fs.ensureDir(join(root, 'session-trash', 'occupied'))
    await fs.ensureDir(join(root, 'sessions', 's2'))
    await expect(fs.rename(join(root, 'sessions', 's2'), join(root, 'session-trash', 'occupied'))).rejects.toThrow(
      /目标已存在/,
    )
    // 拒绝之后两边都还在：源没动，目标也没被替代
    expect(await fs.exists(join(root, 'sessions', 's2'))).toBe(true)
  })
})

it('statFile 量文件、removeFile 幂等删除，且方法能解构出来单独调', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fs-'))
  temps.push(dir)
  const file = join(dir, 'a.txt')
  await writeFile(file, 'hello')
  const port = createFsPort()
  const { statFile, removeFile } = port
  expect(await statFile(file)).toMatchObject({ size: 5 })
  await removeFile(file)
  expect(await port.exists(file)).toBe(false)
  await removeFile(file) // force：已经不在也不抛
})

// 有界头读：对账只为读日志 header，不该为一行付整本日志的内存（`src/server/services/trash/ledger.ts`）。
it('readFileHead 只读开头 maxBytes 字节；文件更短就整份交回；可解构单独调', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fs-head-'))
  temps.push(dir)
  const file = join(dir, 'log.bin')
  await writeFile(file, 'hello world!')
  const { readFileHead } = createFsPort()

  expect((await readFileHead(file, 5)).toString('utf8')).toBe('hello')
  // 上限大于文件：整份交回，不多补 NUL / 不发额外请求。
  expect((await readFileHead(file, 1024)).toString('utf8')).toBe('hello world!')
  // 非正数按 0 读，不抛（"读 0 字节"是合法请求）。
  expect((await readFileHead(file, 0)).length).toBe(0)
  expect((await readFileHead(file, -1)).length).toBe(0)
  // 路径不在照 ENOENT 抛（缺席判据归调用方 / `exists`，ADR-0039）。
  await expect(readFileHead(join(dir, 'missing'), 5)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('反例 C7：sizeOfDir 用 lstat 不追随软链也不因悬空软链 ENOENT 崩掉', async (ctx) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-fs-lstat-'))
  temps.push(root)
  const dir = join(root, 'session')
  const external = join(root, 'external.bin')
  await mkdir(dir)
  await writeFile(join(dir, 'log.txt'), '12345')
  await writeFile(external, 'X'.repeat(5000))
  try {
    await symlink(join(root, 'missing-target'), join(dir, 'dangling'), 'file')
    await symlink(external, join(dir, 'ext-link'), 'file')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM' || code === 'EACCES') {
      ctx.skip()
      return
    }
    throw error
  }
  const bytes = await createFsPort().sizeOfDir(dir)
  expect(bytes).toBeGreaterThanOrEqual(5)
  expect(bytes).toBeLessThan(1000)
})
