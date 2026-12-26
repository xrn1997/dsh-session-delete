/** 维护筛选只提交没有被已选祖先覆盖的根。小清单用预览给出的统一 id，大清单在分块前按宿主 id 别名匹配。
 *  保留原序；有环且没有外部祖先时，以最先遇到的成员代表该环。 */
export function foldCoveredRoots(
  ids: readonly string[],
  descendants: ReadonlyMap<string, readonly string[]>,
  keyOf: (id: string) => string = (id) => id,
): string[] {
  const selected = new Map(ids.map((id) => [keyOf(id), id]))
  const covered = new Set<string>()
  const children = new Map<string, string[]>()
  for (const parent of ids) {
    const kids: string[] = []
    for (const member of descendants.get(parent) ?? []) {
      const child = selected.get(keyOf(member))
      if (child === undefined || child === parent) continue
      covered.add(child)
      kids.push(child)
    }
    if (kids.length > 0) children.set(parent, kids)
  }

  const roots: string[] = []
  const reached = new Set<string>()
  function take(root: string) {
    roots.push(root)
    const queue = [root]
    reached.add(root)
    for (const parent of queue) {
      for (const child of children.get(parent) ?? []) {
        if (reached.has(child)) continue
        reached.add(child)
        queue.push(child)
      }
    }
  }
  for (const id of ids) if (!covered.has(id) && !reached.has(id)) take(id)
  for (const id of ids) if (!reached.has(id)) take(id)
  return roots
}
