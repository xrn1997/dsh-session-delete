/** 只缓存已验证的保护 id。每笔写前重取文件身份，切段或解绑不依赖浏览器刷新；缓存归分发器实例所有。 */
import {
  bindingSources,
  integrationStamp,
  installations,
  type Installations,
} from '../../adapters/integrations/index.js'
import type { BindingSnapshot, BindingProtectionCache, CoreDeps } from '../../deps.js'
import { bareSessionId } from '../domain/closure.js'
import { belongs, protectedSessions } from './integration-groups.js'
import { integrationChanged } from './integration-changed.js'

interface Protection {
  home: string
  stamp: string
  reading: Promise<Omit<BindingSnapshot, 'stamp'> | null>
}

/** 并发写组只合并同一文件身份的解析；解析失败、换代或读不完整均不缓存。 */
export function createBindingProtectionCache(): BindingProtectionCache {
  const snapshots = new WeakMap<CoreDeps['host'], Protection>()
  /** 同批并发写组只合并在飞的指纹探测，落定后立即清除，后续写组仍重新 lstat。 */
  const inflightStamps = new Map<string, Promise<{ profiles: Installations; stamp: string }>>()

  function probeStamp(home: string): Promise<{ profiles: Installations; stamp: string }> {
    const existing = inflightStamps.get(home)
    if (existing !== undefined) return existing
    const pending = (async () => {
      const profiles = await installations(home)
      const stamp = await integrationStamp(home, profiles)
      return { profiles, stamp }
    })().finally(() => {
      if (inflightStamps.get(home) === pending) inflightStamps.delete(home)
    })
    inflightStamps.set(home, pending)
    return pending
  }

  async function loadProtected(deps: CoreDeps, stamp: string, profiles: Installations, wanted?: ReadonlySet<string>) {
    const ids = new Set<string>()
    const whole = new Set<string>()
    // 仍可能在用的归属已由 protectedSessions 收录。摘要还须排除已卸载来源的对话归属。
    let otherClaims: Set<string> | null = new Set()
    let incomplete = false
    for await (const source of bindingSources(deps.home)) {
      const uninstalled = profiles.status(source.provider) === 'uninstalled'
      if (source.status !== 'ok') {
        if (!uninstalled) incomplete = true
        otherClaims = null
      }
      // 卸载解除绑定保护后，普通菜单、批量和 Agent 入口仍不得拆分一个已知对话。
      if (uninstalled) {
        for (const group of source.groups) {
          // 归档登记只作次级定位，不能与对话争归属。
          if (otherClaims && source.provider !== 'ds-bot' && !group.archive) {
            for (const member of group.members) {
              const id = bareSessionId(member.sessionId)
              if ((!wanted || wanted.has(id)) && belongs(source, member)) otherClaims.add(id)
            }
          }
          // 共享引用会撤销整段迁移资格，但仍不能绕道普通入口拆走未共享的部分。
          if (!group.conversation && !group.segmentIds?.length) continue
          // DS-Bot 的继承来源只有共享引用，没有本线程的段号。
          const owned = group.members.filter((member) =>
            group.segmentIds?.length ? member.order !== undefined : belongs(source, member),
          )
          if (owned.length < 2 && !group.segmentIds?.length) continue
          for (const member of owned) {
            const id = bareSessionId(member.sessionId)
            if (!wanted || wanted.has(id)) whole.add(id)
          }
        }
      }
      for (const id of protectedSessions([source], profiles)) {
        if (!wanted || wanted.has(id)) ids.add(id)
      }
      // 超过缓存容量只记录需按目标重查，绝不复用截断的保护集。
      if (!wanted && ids.size + whole.size + (otherClaims?.size ?? 0) > 25_000) return null
    }
    if (stamp !== (await integrationStamp(deps.home))) throw integrationChanged()
    if (otherClaims === null && snapshots.get(deps.host)?.stamp === stamp) snapshots.delete(deps.host)
    return { ids, whole, incomplete, otherClaims }
  }

  async function readProtectionFromDisk(deps: CoreDeps, ids: readonly string[]): Promise<BindingSnapshot> {
    // 另一组可能在本组摘工作区或重试前就开始读索引。等它读完（忽略其瞬态失败以免传染），只合并从本次复核之后开始的探测。
    await inflightStamps.get(deps.home)?.catch(() => undefined)
    const { profiles, stamp } = await probeStamp(deps.home)
    let state = snapshots.get(deps.host)
    if (!state || state.stamp !== stamp || state.home !== deps.home) {
      const reading = loadProtected(deps, stamp, profiles)
      state = { home: deps.home, stamp, reading }
      snapshots.set(deps.host, state)
      void reading.catch(() => {
        if (snapshots.get(deps.host)?.reading === reading) snapshots.delete(deps.host)
      })
    }
    const protection =
      (await state.reading) ?? (await loadProtected(deps, stamp, profiles, new Set(ids.map(bareSessionId))))
    if (!protection) throw integrationChanged()
    return { ...protection, stamp }
  }

  return { read: readProtectionFromDisk }
}
