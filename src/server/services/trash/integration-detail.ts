/** 每个 dispatcher 独立持有最近一份完整清单的定位表。无正文缓存，读操作不经过写入准入。 */
import { createHash } from 'node:crypto'
import type { IntegrationDetailWire } from '../../../shared/wire.js'
import { privacyStamp } from '../../adapters/integrations/index.js'
import { projectDirOfCwd } from '../../adapters/ports/host-port.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import type { SessionRecord } from '../log/session-log.js'
import { createDetailFold, visitHostSession } from './detail.js'
import { sessionDirForId, type TrashEntry } from './entry.js'
import { ChangedSessionFile, hostFileStamp, readSessionFile } from './external-log.js'
import { integrationSnapshot, type LocatedHost } from './integrations.js'

/** 定位键对应一份具体的正文。各来源自行核实身份，统一按顺序提交日志记录。 */
interface LocatedLog {
  readonly source: IntegrationDetailWire['source']
  readonly sessionId: string
  readonly readKey: string
  read(deps: CoreDeps, consume: (record: SessionRecord) => void, signal: AbortSignal): Promise<void>
}

class HostLog implements LocatedLog {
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

function stale() {
  return verbErrorText('not-found', failureText('integration-stale'), '会话来源已变化，请刷新其他会话列表')
}

export class IntegrationReader {
  private targets = new Map<string, LocatedLog>()
  private privacy?: string
  private listSeq = 0
  private committedSeq = 0

  async list(deps: CoreDeps, entries: readonly TrashEntry[] | undefined, signal: AbortSignal) {
    const seq = ++this.listSeq
    const privacy = await privacyStamp(deps.home)
    const snapshot = await integrationSnapshot(deps, entries, { mode: 'list', signal })
    if (privacy !== (await privacyStamp(deps.home))) throw stale()
    signal.throwIfAborted()
    // 只在新于已提交序号时整体替换：晚到的旧 list 不覆盖新清单，且中途取消/失败的新请求不会阻断有效清单提交。
    const targets = new Map<string, LocatedLog>()
    for (const preview of snapshot.previews) {
      const { row } = preview
      const log = 'log' in preview ? preview.log : new HostLog(preview.indexId, preview.current, preview.identity)
      if (log.sessionId !== row.sessionId) continue
      if ('identity' in preview && preview.identity.title) row.title = preview.identity.title
      row.readKey = log.readKey
      row.readSource = log.source
      targets.set(log.readKey, log)
    }
    if (seq > this.committedSeq) {
      this.committedSeq = seq
      this.targets = targets
      this.privacy = privacy
    }
    return snapshot.report
  }

  async detail(
    deps: CoreDeps,
    { sessionId, readKey, before }: { sessionId: string; readKey: string; before?: number | undefined },
    signal: AbortSignal,
  ): Promise<IntegrationDetailWire> {
    signal.throwIfAborted()
    const target = this.targets.get(readKey)
    const privacy = this.privacy
    if (!target || target.sessionId !== sessionId || privacy !== (await privacyStamp(deps.home))) throw stale()
    try {
      const fold = createDetailFold(undefined, before)
      await target.read(deps, (record) => fold.add(record), signal)
      if (privacy !== (await privacyStamp(deps.home))) throw new ChangedSessionFile()
      signal.throwIfAborted()
      return { sessionId, source: target.source, ...fold.finish() }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ChangedSessionFile) throw stale()
      throw verbErrorText('io', failureText('integration-unreadable'), '无法读取会话正文', error)
    }
  }
}
