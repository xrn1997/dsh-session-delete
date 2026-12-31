/** 每个 dispatcher 独立持有最近一份完整清单的定位表。无正文缓存，读操作不经过写入准入。 */
import type { IntegrationDetailWire } from '../../../shared/wire.js'
import { privacyStamp } from '../../adapters/integrations/index.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { createDetailFold } from './detail.js'
import type { TrashEntry } from './entry.js'
import { ChangedSessionFile } from './external-log.js'
import type { LocatedLog } from './integration-log.js'
import { integrationSnapshot } from './integrations.js'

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
    if (seq > this.committedSeq) {
      this.committedSeq = seq
      this.targets = snapshot.locatedLogs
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
