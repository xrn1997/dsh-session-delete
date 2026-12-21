/** 会话闭包（session closure）的唯一实现：`session-` 前缀归一 + 传递闭包 + 首见去重。
 *  零依赖纯部件：不碰盘、不碰端口类型，一个 import 都不许有。 */

/** 闭包里的一个节点：本部件只认这两个字段；端口的后代记录与语料的 SessionIdentity 都满足它。 */
export interface ClosureNode {
  readonly sessionId: string
  readonly projectDir: string
}

/** 会话 id 去掉 `session-` 前缀后的形状：两代宿主写法不同，归堆 / 去重一律按它比。 */
export function bareSessionId(id: string): string {
  return id.startsWith('session-') ? id.slice('session-'.length) : id
}

/** 一个 id 的全部可能写法，原写法在前：逐层问宿主时按这些写法问，宿主不替我们归一。 */
export function sessionIdShapes(id: string): string[] {
  const bare = bareSessionId(id)
  return [...new Set([id, bare, `session-${bare}`])]
}

/** 归属回溯只沿依赖子会话（`origin:'subagent'` 或 `'side'`）的父链：普通 fork 的 `parentSession` 只是来源，不继承父的工作区归属。 */
export interface OwnershipNode extends ClosureNode {
  readonly parentSessionId?: string
  readonly subagent: boolean
  readonly side?: boolean
}

/** 依赖子会话的 header `origin` 判据：只收 `subagent` 与 `side`；普通 fork / rewind / 缺席都不是依赖子会话。 */
export function isDependentOrigin(origin: string | undefined): boolean {
  return origin === 'subagent' || origin === 'side'
}

/** 依赖子会话：`subagent` 或 `side`；普通 fork / rewind 不继承也不进组。 */
export function isDependentSession(node: { readonly subagent: boolean; readonly side?: boolean }): boolean {
  return node.subagent || node.side === true
}

/** 依赖子会话的 `子(bare) → 父(bare)` 映射：只有 `subagent` / `side` 建边，普通 fork / rewind / 缺失 origin 自然截断。
 *  同一 bare 重复出现时首见胜，与全局去重口径一致。 */
export function dependentParentMap(nodes: readonly OwnershipNode[]): Map<string, string> {
  const parents = new Map<string, string>()
  for (const node of nodes) {
    if (!isDependentSession(node)) continue
    const parent = node.parentSessionId
    if (parent === undefined || parent.length === 0) continue
    const bare = bareSessionId(node.sessionId)
    if (!parents.has(bare)) parents.set(bare, bareSessionId(parent))
  }
  return parents
}

/** 沿依赖子会话父链回溯自身与所有祖先（均按 bare 归一、防环）；非依赖会话只含自身。 */
export function dependentChainOf(parents: ReadonlyMap<string, string>, id: string): string[] {
  const chain: string[] = []
  const seen = new Set<string>()
  let cursor: string | undefined = bareSessionId(id)
  while (cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor)
    chain.push(cursor)
    cursor = parents.get(cursor)
  }
  return chain
}

/** 有效工作区归属的 bare id 集合：直接归账的会话，加上沿依赖子会话父链可回溯到归账祖先的后代。
 *  子代理与 side 不是宿主工作区账本的一员；它的归属从祖先继承。 */
export function ownedBaresOf(owned: Iterable<string>, nodes: readonly OwnershipNode[]): Set<string> {
  const out = new Set<string>()
  for (const id of owned) out.add(bareSessionId(id))
  const children = new Map<string, OwnershipNode[]>()
  for (const node of nodes) {
    if (!isDependentSession(node)) continue
    const parent = node.parentSessionId
    if (parent === undefined || parent.length === 0) continue
    const key = bareSessionId(parent)
    const list = children.get(key)
    if (list === undefined) children.set(key, [node])
    else list.push(node)
  }
  for (const root of [...out]) {
    for (const descendant of closureOf(children, root)) out.add(bareSessionId(descendant.sessionId))
  }
  return out
}

/** parent(bare) 的传递闭包：深度不限、防环、首见去重（都按 bare 比）；结果不含根自己。
 *  真出现环时代价是「少数一条」，不是把清单读挂死。 */
export function closureOf<N extends ClosureNode>(children: ReadonlyMap<string, readonly N[]>, root: string): N[] {
  const out: N[] = []
  const seen = new Set([bareSessionId(root)])
  let frontier = [...seen]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const bare of frontier) {
      for (const kid of children.get(bare) ?? []) {
        const kidBare = bareSessionId(kid.sessionId)
        if (seen.has(kidBare)) continue
        seen.add(kidBare)
        out.push(kid)
        next.push(kidBare)
      }
    }
    frontier = next
  }
  return out
}

/** 同一条记录两代写法只认第一次出现（保原序）；全局去重只有这一处实现。 */
export function firstByBare<N extends ClosureNode>(members: readonly N[]): N[] {
  const seen = new Set<string>()
  const out: N[] = []
  for (const member of members) {
    const bare = bareSessionId(member.sessionId)
    if (seen.has(bare)) continue
    seen.add(bare)
    out.push(member)
  }
  return out
}

/** 整表语料 → 根闭包组：`parentSessionId` 不在 `known` 里的依赖子会话（`subagent` / `side`）各自成一组。
 *  组内后代走 `closureOf`，`claimed` 让一条记录只归第一个认领它的根。
 *  后代也必须是依赖子会话（`subagent` / `side`）起源：普通 fork 的 `parentSession` 只是来源记录，不穿过它收孩子（否则会误删分支）。
 *  组序与成员序按语料原序；「已知父为什么排除」住 `verbs/orphan-subagents.ts`。 */
export function orphanRootsOf<
  N extends ClosureNode & { readonly parentSessionId?: string; readonly subagent: boolean; readonly side?: boolean },
>(
  corpus: readonly N[],
  known: Iterable<string>,
): { root: N; parentSessionId: string; members: readonly [N, ...N[]] }[] {
  const knownBares = new Set<string>()
  for (const id of known) knownBares.add(bareSessionId(id))

  const children = new Map<string, N[]>()
  for (const session of corpus) {
    const parent = session.parentSessionId
    if (parent === undefined) continue
    if (!isDependentSession(session)) continue
    const key = bareSessionId(parent)
    const list = children.get(key)
    if (list === undefined) children.set(key, [session])
    else list.push(session)
  }

  const claimed = new Set<string>()
  const groups: { root: N; parentSessionId: string; members: readonly [N, ...N[]] }[] = []
  for (const session of corpus) {
    const parent = session.parentSessionId
    if (!isDependentSession(session) || parent === undefined) continue
    if (knownBares.has(bareSessionId(parent))) continue
    const rootBare = bareSessionId(session.sessionId)
    if (claimed.has(rootBare)) continue
    claimed.add(rootBare)
    const members: [N, ...N[]] = [session]
    for (const descendant of closureOf(children, rootBare)) {
      const bare = bareSessionId(descendant.sessionId)
      if (claimed.has(bare)) continue
      claimed.add(bare)
      members.push(descendant)
    }
    groups.push({ root: session, parentSessionId: parent, members })
  }
  return groups
}
