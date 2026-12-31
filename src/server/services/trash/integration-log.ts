/** 其他会话正文的定位键与读句柄；宿主原件与外部副本共用同一个读接口。 */
import { createHash } from 'node:crypto'
import type { IntegrationDetailWire } from '../../../shared/wire.js'
import { projectDirOfCwd, type SessionIdentity } from '../../adapters/ports/host-port.js'
import type { CoreDeps } from '../../deps.js'
import type { SessionRecord } from '../log/session-log.js'
import { visitHostSession } from './detail-fold.js'
import { sessionDirForId } from './entry.js'
import { ChangedSessionFile, hostFileStamp, readSessionFile } from './external-log.js'

export interface LocatedHost extends SessionIdentity {
  readonly fileStamp?: string
}

/** 定位键对应一份具体的正文。各来源自行核实身份，统一按顺序提交日志记录。 */
export interface LocatedLog {
  readonly source: IntegrationDetailWire['source']
  readonly sessionId: string
  readonly readKey: string
  read(deps: CoreDeps, consume: (record: SessionRecord) => void, signal: AbortSignal): Promise<void>
}

export class HostLog implements LocatedLog {
  readonly source = 'session'
  readonly sessionId: string
  readonly readKey: string
  readonly #identity: LocatedHost
  readonly #current: () => Promise<boolean>

  constructor(indexId: string, current: () => Promise<boolean>, identity: LocatedHost) {
    this.#current = current
    this.#identity = identity
    this.sessionId = identity.sessionId
    this.readKey = createHash('sha256')
      .update(
        JSON.stringify([
          this.source,
          indexId,
          this.sessionId,
          identity.projectDir,
          identity.createdAt,
          identity.fileStamp,
        ]),
      )
      .digest('hex')
  }

  async #check(deps: CoreDeps, signal: AbortSignal) {
    const dir = sessionDirForId(this.#identity.projectDir, this.sessionId, deps.home)
    if (!(await this.#current())) throw new ChangedSessionFile()
    const { fileStamp, projectDir } = this.#identity
    if (fileStamp !== undefined) {
      if (fileStamp !== (await hostFileStamp(deps.home, projectDir, this.sessionId, signal)))
        throw new ChangedSessionFile()
      return
    }
    if (this.#identity.live) {
      if (await deps.host.isLive(this.sessionId)) return
      // 宿主的 activity 只表示有任务在跑，空闲的内存会话仍可能尚未落盘。
      if ((await deps.host.projectDirOf(this.sessionId)) === this.#identity.projectDir) return
    }
    if (!(await deps.fs.exists(dir))) throw new ChangedSessionFile()
  }

  async read(deps: CoreDeps, consume: (record: SessionRecord) => void, signal: AbortSignal) {
    await this.#check(deps, signal)
    signal.throwIfAborted()
    await this.#replay(deps, consume, signal)
    signal.throwIfAborted()
    await this.#check(deps, signal)
  }

  #verifyHeader(header: Pick<SessionRecord, 'createdAt' | 'cwd'>) {
    const { createdAt, projectDir } = this.#identity
    if ((createdAt !== undefined && header.createdAt !== createdAt) || projectDirOfCwd(header.cwd) !== projectDir)
      throw new ChangedSessionFile()
  }

  async #replay(deps: CoreDeps, consume: (record: SessionRecord) => void, signal: AbortSignal) {
    const { sessionId, projectDir, createdAt, fileStamp } = this.#identity
    let log
    try {
      log = await deps.host.readSession(sessionId)
    } catch (error) {
      signal.throwIfAborted()
      // 仅限回放不可用或会话不在回放索引。权限错误不降级，也不搜索同名目录。
      const code = (error as { code?: unknown } | null)?.code
      if (code !== 'SESSION_QUERY_SESSION_NOT_FOUND' && code !== 'SESSION_REPLAY_UNAVAILABLE') throw error
      if (createdAt === undefined && fileStamp === undefined) throw new ChangedSessionFile()
      return readSessionFile(
        deps.home,
        { root: 'sessions', parent: projectDir, sessionId, stamp: fileStamp },
        (record) => {
          if (record.type === 'session') this.#verifyHeader(record)
          consume(record)
        },
        signal,
      )
    }
    this.#verifyHeader(log.session)
    visitHostSession(log, consume)
  }
}
