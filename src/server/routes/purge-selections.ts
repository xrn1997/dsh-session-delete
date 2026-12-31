/** 清单码只能还原勾选。每个 dispatcher 独享，撤权沿用工具注册的生命周期；不存标题、路径或审批凭据。 */
import { createHash, randomInt } from 'node:crypto'
import type { PurgeSelectionWire } from '../../shared/wire.js'
import type { CoreDeps, DeleteDeps } from '../deps.js'
import type { TrashLedger } from '../services/trash/ledger.js'
import { failureText, verbErrorText } from '../errors.js'
import type { TrashEntry } from '../services/trash/entry.js'
import { visibleGroups } from '../services/trash/groups.js'
import { AgentScopeError, scopeFromRows, type AgentCall } from '../services/verbs/agent-scope.js'

const expiresIn = 30 * 60
const capacity = 20
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

type Targets = Awaited<ReturnType<typeof scopeFromRows>>['targets']

interface WatchedGroup {
  readonly fingerprint: string
  readonly entryIds: ReadonlySet<string>
}

interface Selection {
  readonly caller: string
  readonly lifetime: AbortSignal
  readonly expiresAt: number
  readonly groups: Map<string, WatchedGroup>
}

interface DepartureWatcher {
  readonly entryIds: Set<string>
  /** 监视期间发生过的全部离场条目 id：目标集晚到（异步展开后 `addTargets`）时据此补判窗口内离场。 */
  readonly seen: Set<string>
  departed: boolean
}

export interface EntryWatcher {
  addTargets(targets: Targets): void
  departed(): boolean
  dispose(): void
}

// 固定大小的组快照覆盖清册成员、毫秒级移入时间与盘上后代。顺序变化也保守地要求重选。
function fingerprint(target: Targets[number]): string {
  return createHash('sha256').update(JSON.stringify(target)).digest('hex')
}

function entryIdsOf(id: string, members: Targets[number]['members']): Set<string> {
  const out = new Set<string>([id])
  for (const member of members) {
    if (member.entryId !== undefined) out.add(member.entryId)
  }
  return out
}

export function createPurgeSelections(now: () => number) {
  const active = new Map<string, Selection>()
  const watchers = new Set<DepartureWatcher>()
  function find(code: string) {
    const time = now()
    for (const [key, item] of active) {
      if (item.lifetime.aborted || item.expiresAt <= time) active.delete(key)
    }
    return active.get(code)
  }
  function issue(call: AgentCall, targets: Targets, lifetime: AbortSignal) {
    const groups = new Map<string, WatchedGroup>()
    for (const target of targets) {
      const { id, members } = target
      const root = members[0]
      if (!root || root.entryId !== id || root.groupId !== id)
        throw new AgentScopeError('仅可为回收站中的现有组根生成清单码，请重新查询条目')
      groups.set(id, { fingerprint: fingerprint(target), entryIds: entryIdsOf(id, members) })
    }
    let selectionCode: string
    do {
      const chars = Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join('')
      selectionCode = chars.slice(0, 4) + '-' + chars.slice(4)
    } while (find(selectionCode))
    if (active.size >= capacity) {
      const oldest = active.keys().next().value
      if (oldest !== undefined) active.delete(oldest)
    }
    active.set(selectionCode, {
      caller: call.caller,
      lifetime,
      groups,
      expiresAt: now() + expiresIn * 1000,
    })
    return { status: 'manual-required', selectionCode, groupCount: groups.size, expiresIn, deleted: false }
  }
  // 恢复后立即再移入，连毫秒时间都可能相同。清单码与待批准操作共用同一离场判据，旧操作不能重新命中新条目。
  function invalidate(ids: readonly string[]) {
    if (ids.length === 0) return
    const departed = new Set(ids)
    for (const item of active.values()) {
      for (const [groupId, group] of item.groups) {
        if (group.fingerprint === '') continue
        for (const id of group.entryIds) {
          if (departed.has(id)) {
            item.groups.set(groupId, { fingerprint: '', entryIds: group.entryIds })
            break
          }
        }
      }
    }
    for (const watcher of watchers) {
      for (const id of ids) watcher.seen.add(id)
      if (watcher.departed) continue
      for (const id of watcher.entryIds) {
        if (departed.has(id)) {
          watcher.departed = true
          break
        }
      }
    }
  }
  /** 把离场失效挂到清册：真实清册走 onRemoved 事件；没有事件的替身清册在端口边界兜底成功删行。 */
  function attach(ledger: TrashLedger): TrashLedger {
    if (ledger.onRemoved !== undefined) {
      ledger.onRemoved(invalidate)
      return ledger
    }
    return {
      ...ledger,
      async remove(id) {
        await ledger.remove(id)
        invalidate([id])
      },
      async removeMany(ids) {
        await ledger.removeMany(ids)
        invalidate(ids)
      },
      beginBatch(options) {
        return ledger.beginBatch({
          ...options,
          onCommittedRemoves: (ids) => {
            invalidate(ids)
            options?.onCommittedRemoves?.(ids)
          },
        })
      },
    }
  }
  function watch(initialIds: readonly string[]): EntryWatcher {
    const watcher: DepartureWatcher = { entryIds: new Set(initialIds), seen: new Set(), departed: false }
    watchers.add(watcher)
    return {
      addTargets(targets) {
        for (const { id, members } of targets) {
          for (const entryId of entryIdsOf(id, members)) {
            watcher.entryIds.add(entryId)
            if (watcher.seen.has(entryId)) watcher.departed = true
          }
        }
      },
      departed: () => watcher.departed,
      dispose() {
        watchers.delete(watcher)
      },
    }
  }
  return { issue, find, watch, attach }
}

export type PurgeSelections = ReturnType<typeof createPurgeSelections>

function changed() {
  return verbErrorText('not-found', failureText('selection-changed'), '清单已失效或范围已变化，请重新核对')
}

function scopeFailure(error: unknown): never {
  if (error instanceof AgentScopeError) throw changed()
  throw error
}

/** 导入跳过不再匹配的组。提交时仍勾选的导入组若有变化，整批停止。 */
export async function readPurgeSelection(
  deps: CoreDeps,
  selection: Selection,
  rows: readonly TrashEntry[],
  signal: AbortSignal,
): Promise<PurgeSelectionWire> {
  const { caller, groups } = selection
  const ids = visibleGroups(rows)
    .filter(({ root }) => {
      const group = groups.get(root.id)
      return group !== undefined && group.fingerprint !== ''
    })
    .map(({ root }) => root.id)
  const { targets } = await scopeFromRows(deps, { action: 'purge', ids, caller, signal }, rows, {
    skipInvalidGroups: true,
  }).catch(scopeFailure)
  const entries = targets.flatMap((target) => {
    const { id, members } = target
    const deletedAt = members[0]?.deletedAt
    const expected = groups.get(id)?.fingerprint
    return deletedAt !== undefined && expected !== undefined && expected !== '' && expected === fingerprint(target)
      ? [{ id, deletedAt }]
      : []
  })
  return { total: groups.size, entries }
}

export async function guardSelection(
  deps: DeleteDeps,
  find: PurgeSelections['find'],
  code: string,
  ids: string[],
  signal: AbortSignal,
) {
  const selection = find(code)
  if (!selection) throw changed()
  const { caller, groups } = selection
  const imported = ids.filter((id) => groups.has(id))
  if (!imported.length) throw changed()
  const rows = await deps.ledger.list('write')
  const { targets } = await scopeFromRows(deps, { action: 'purge', ids: imported, caller, signal }, rows).catch(
    scopeFailure,
  )
  if (find(code) !== selection) throw changed()
  for (const target of targets) {
    const { id, members } = target
    const expected = groups.get(id)?.fingerprint
    if (!members.length || expected === undefined || expected === '' || expected !== fingerprint(target)) {
      throw changed()
    }
  }
  return rows
}
