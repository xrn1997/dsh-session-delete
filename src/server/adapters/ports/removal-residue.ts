import { createHash, randomBytes } from 'node:crypto'
import { rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { TRASH_DIR_NAME } from '../../../shared/wire.js'

export interface RemovalScope {
  readonly home: string
  readonly identity: string
}

export class PendingRemoval extends Error {
  constructor(cause: unknown) {
    super(`会话已移出，物理清理待重试：${String(cause)}`, { cause })
  }
}

export class NotDirectoryError extends Error {
  constructor(path: string) {
    super(`会话目录不是普通目录：${path}`)
  }
}

const residue = /^\.dsd-purge-v1-([a-f0-9]{32})-([a-f0-9]{64})$/
function residueName(nonce: string, identity: string) {
  const digest = createHash('sha256').update(nonce).update(identity).digest('hex')
  return `.dsd-purge-v1-${nonce}-${digest}`
}

/** 名称绑定原目录的设备、文件号和出生时间。对账不信前缀，不跟随链接，不接管宿主自己的残留。 */
export function removalStorage(
  identityOf: (path: string) => Promise<string | undefined>,
  erase = (path: string) => rm(path, { recursive: true, force: false }),
) {
  const sweepRemovals = async (home: string, names: readonly string[]) => {
    const root = join(home, TRASH_DIR_NAME)
    for (const name of names) {
      const nonce = residue.exec(name)?.[1]
      if (!nonce) continue
      try {
        if (!(await identityOf(root))) return
        const path = join(root, name)
        const identity = await identityOf(path)
        if (identity && residueName(nonce, identity) === name) await erase(path)
      } catch (error) {
        console.warn('[dsh-session-delete] 删除残留暂未清理', error)
      }
    }
  }

  const removeDir = async (dir: string, { home, identity }: RemovalScope) => {
    const root = resolve(home, TRASH_DIR_NAME)
    const parent = dirname(resolve(dir))
    if (parent !== root && dirname(parent) !== resolve(home, 'sessions')) throw new Error('拒绝删除未知来源的目录')
    if (parent !== root) {
      if (!(await identityOf(resolve(home, 'sessions'))) || !(await identityOf(parent)))
        throw new Error('会话项目目录缺席')
    }
    // 初次使用由执行器核对清册后建站。删除期间离线的根绝不能原地重建。
    if (!(await identityOf(root))) throw new Error('回收站根目录缺席')
    const to = join(root, residueName(randomBytes(16).toString('hex'), identity))
    if ((await identityOf(dir)) !== identity) throw new Error('会话目录已变更')
    await rename(dir, to)
    // 若检查与 rename 之间被替换（包括替换为文件或链接），不能递归删除替代品，也不能按待清理残留回报。
    let moved: string | null | undefined
    try {
      moved = await identityOf(to)
    } catch (error) {
      if (error instanceof NotDirectoryError) moved = null
      else throw new PendingRemoval(error)
    }
    if (moved !== identity) {
      if (moved !== undefined) {
        try {
          if ((await identityOf(dir)) === undefined) await rename(to, dir)
        } catch (error) {
          if (!(error instanceof NotDirectoryError)) throw error
        }
      }
      throw new Error('会话目录身份已变更')
    }
    try {
      await erase(to)
    } catch (error) {
      throw new PendingRemoval(error)
    }
  }
  return { removeDir, sweepRemovals }
}
