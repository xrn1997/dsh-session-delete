/** 只缓存已验证的保护 id。每笔写前重取文件身份，切段或解绑不依赖浏览器刷新。 */
import { bindingSources, integrationStamp } from '../../adapters/integrations/index.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import { hostFileStamp } from '../trash/external-log.js'
import { integrationSnapshot, protectedSessions } from '../trash/integrations.js'
import { filterChanged, type FilterMoveChecks } from './delete-groups.js'

interface Protection {
  home: string
  stamp: string
  reading: Promise<Set<string> | null>
}
const snapshots = new WeakMap<CoreDeps['host'], Protection>()

/** 并发写组只合并同一文件身份的解析；解析失败、换代或读不完整均不缓存。 */
async function loadProtected(deps: CoreDeps, stamp: string, wanted?: ReadonlySet<string>) {
  const ids = new Set<string>()
  let complete = true
  for await (const source of bindingSources(deps.home)) {
    if (source.status !== 'ok') complete = false
    for (const id of protectedSessions([source])) {
      if (!wanted || wanted.has(id)) ids.add(id)
      // 超过缓存容量只记录需按目标重查，绝不复用截断的保护集。
      if (!wanted && ids.size > 25_000) return null
    }
  }
  if (stamp !== (await integrationStamp(deps.home))) throw filterChanged('integrations')
  if (!complete && snapshots.get(deps.host)?.stamp === stamp) snapshots.delete(deps.host)
  return ids
}

export async function checkBindings(deps: CoreDeps, ids: readonly string[]): Promise<string> {
  if (!ids.length) return ''
  const stamp = await integrationStamp(deps.home)
  let state = snapshots.get(deps.host)
  if (!state || state.stamp !== stamp || state.home !== deps.home) {
    const reading = loadProtected(deps, stamp)
    state = { home: deps.home, stamp, reading }
    snapshots.set(deps.host, state)
    void reading.catch(() => {
      if (snapshots.get(deps.host)?.reading === reading) snapshots.delete(deps.host)
    })
  }
  const protectedIds = (await state.reading) ?? (await loadProtected(deps, stamp, new Set(ids.map(bareSessionId))))
  if (!protectedIds) throw filterChanged('integrations')
  for (const id of ids)
    if (protectedIds.has(bareSessionId(id))) {
      throw verbErrorText('live', failureText('integration-protected', { id }), `第三方插件仍在使用该会话：${id}`)
    }
  return stamp
}

/** 重新核实勾选上界，再对照实际将要搬移的项目目录和工作区。 */
export async function confirmHistory(
  deps: CoreDeps,
  revision: string,
  checks: FilterMoveChecks,
): Promise<FilterMoveChecks> {
  const { report, stamp, targets } = await integrationSnapshot(deps, await deps.ledger.raw(), { mode: 'admission' })
  return {
    admit(id) {
      if (report.revision !== revision || !targets.has(id)) throw filterChanged(id)
      checks.admit(id)
    },
    async recheck(id, workspaceId, projectDir, currentStamp) {
      const target = targets.get(id)
      if (
        !target ||
        target.projectDir !== projectDir ||
        target.workspaceId !== workspaceId ||
        currentStamp !== stamp ||
        !(await deps.host.isArchived(id))
      )
        throw filterChanged(id)
      await checks.recheck(id, workspaceId, projectDir, currentStamp)
      if (target.fileStamp !== undefined) {
        const stamp = await hostFileStamp(deps.home, projectDir, id).catch(() => undefined)
        if (stamp !== target.fileStamp) throw filterChanged(id)
      }
    },
  }
}
