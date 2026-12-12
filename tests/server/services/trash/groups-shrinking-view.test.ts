// 主 subject：`src/server/services/trash/groups.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
/**
 * 收缩视图的持有机制（`src/server/services/trash/groups.ts`）：一份「原始快照 + 会收缩的当前视图」，
 * entry 适配与清册作用域共用。判据不在这份测试里重写——三态与按组收缩的口径由
 * `tests/server/services/trash/groups.test.ts` 钉住，这里钉的是**持有**：claim 只读可重复、take / takeAll 收缩当前视图、
 * view 交当前行。
 */
import { describe, expect, it } from 'vitest'
import type { TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { createShrinkingView } from '../../../../src/server/services/trash/groups.js'
import { trashEntry } from '../../../support/world.js'

const row = (id: string, parentEntryId?: string): TrashEntry =>
  trashEntry(id, { title: id, sizeBytes: 10, ...(parentEntryId === undefined ? {} : { parentEntryId }) })

const ids = (rows: readonly TrashEntry[]): string[] => rows.map((entry) => entry.id)

describe('createShrinkingView：收缩视图的持有机制（entry 适配与清册作用域共用这一份）', () => {
  const rows = [row('p'), row('k', 'p'), row('solo')]

  it('claim 三态：起手 fresh 带整组；take 后原组 carried；原始快照认不出的 id 是 absent', () => {
    const view = createShrinkingView(rows)
    const first = view.claim('p')
    expect(first.verdict).toBe('fresh')
    if (first.verdict !== 'fresh') return
    expect(ids(first.group)).toEqual(['p', 'k'])
    view.take('p')
    expect(view.claim('p').verdict).toBe('carried')
    expect(view.claim('k').verdict).toBe('carried')
    expect(view.claim('ghost').verdict).toBe('absent')
  })

  // 挂起条目的附件扫描吃「批初的整组」，不是执行期剩下的行：take 之后 originalGroup 仍交原组。
  it('originalGroup 始终交批初整组，take 不改变它', () => {
    const view = createShrinkingView(rows)
    view.take('p')
    expect(ids(view.view())).toEqual(['solo'])
    expect(ids(view.originalGroup('p'))).toEqual(['p', 'k'])
    expect(view.claim('p').verdict).toBe('carried')
  })

  it('take 按组收缩当前视图：组根整组走（判据与 `groupOf` 同一条口径）', () => {
    const view = createShrinkingView(rows)
    expect(ids(view.view())).toEqual(['p', 'k', 'solo'])
    view.take('p')
    expect(ids(view.view())).toEqual(['solo'])
  })

  it('take 只摘一条 id 的组，不动同批别的行', () => {
    const view = createShrinkingView(rows)
    view.take('k')
    expect(ids(view.view())).toEqual(['p', 'solo'])
  })

  // 嵌套组：`mid` 自己也是孩子，整组只有它自己——收缩不许把孙代 `leaf` 一起带走。
  it('嵌套组：take `mid` 不动孙代 `leaf`', () => {
    const view = createShrinkingView([row('top'), row('mid', 'top'), row('leaf', 'mid')])
    view.take('mid')
    expect(ids(view.view())).toEqual(['top', 'leaf'])
  })

  // 父行已被别的路径摘掉：指着它的孩子自己占一行，take 这个幽灵父要收掉那批孩子。
  it('幽灵父：take 清册里没有的父 id 收掉指向它的那批孩子', () => {
    const view = createShrinkingView([row('k1', 'p'), row('k2', 'p'), row('solo')])
    view.take('p')
    expect(ids(view.view())).toEqual(['solo'])
  })

  it('take 清册里没有的 id：视图一条不少', () => {
    const view = createShrinkingView(rows)
    view.take('nope')
    expect(ids(view.view())).toEqual(['p', 'k', 'solo'])
  })

  it('takeAll 收缩到底：视图空、原始快照里认得出的全 carried，认不出的仍是 absent', () => {
    const view = createShrinkingView(rows)
    view.takeAll()
    expect(ids(view.view())).toEqual([])
    expect(view.claim('p').verdict).toBe('carried')
    expect(view.claim('solo').verdict).toBe('carried')
    expect(view.claim('ghost').verdict).toBe('absent')
  })

  it('claim 只读：连问两次不改视图，view 仍按清册原序', () => {
    const view = createShrinkingView(rows)
    expect(view.claim('p').verdict).toBe('fresh')
    expect(view.claim('p').verdict).toBe('fresh')
    expect(ids(view.view())).toEqual(['p', 'k', 'solo'])
  })

  // 批预裁决的演化循环（entry 适配与清册作用域共用的那一份）：裁决只动本地那份视图，
  // 执行视图要等 take——第二波补跑「失败组重新认领得到」的前提就钉在这里。
  it('claimAll 输入序演化：同组后来者 carried、幽灵 absent，执行视图不动', () => {
    const view = createShrinkingView(rows)
    const claims = view.claimAll(['p', 'k', 'ghost'])
    expect(claims.map((claim) => claim.verdict)).toEqual(['fresh', 'carried', 'absent'])
    // 裁决没动手：同名单再走一遍 verdict 不变（执行视图还在），take 之后才换脸。
    expect(view.claimAll(['p', 'k', 'ghost']).map((claim) => claim.verdict)).toEqual(['fresh', 'carried', 'absent'])
    expect(ids(view.view())).toEqual(['p', 'k', 'solo'])
    view.takeRows(['k'])
    // 执行视图里没了、原始快照认得 ⇒ carried；父行自己还在 ⇒ fresh（摘子不扩组）。
    expect(view.claimAll(['k'])[0]?.verdict).toBe('carried')
    expect(view.claimAll(['p'])[0]?.verdict).toBe('fresh')
  })
})
