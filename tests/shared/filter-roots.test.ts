import { expect, it } from 'vitest'
import { foldCoveredRoots } from '../../src/shared/filter-roots.js'

it('只由已选祖先覆盖后代，保留独立根顺序，未选祖先不能带走已选子会话', () => {
  const members = new Map([
    ['parent', ['parent', 'child', 'external']],
    ['child', ['grandchild']],
  ])
  expect(foldCoveredRoots(['grandchild', 'fork', 'child', 'parent'], members)).toEqual(['fork', 'parent'])
  expect(foldCoveredRoots(['grandchild', 'fork', 'child'], members)).toEqual(['fork', 'child'])
})

it('独立环按输入序补一个根，已被其他根覆盖的环无需再补', () => {
  const members = new Map([
    ['a', ['b']],
    ['b', ['a']],
    ['parent', ['a']],
  ])
  expect(foldCoveredRoots(['b', 'a'], members)).toEqual(['b'])
  expect(foldCoveredRoots(['b', 'a', 'parent'], members)).toEqual(['parent'])
})

it('输入含重复 id 时不输出重复根', () => {
  expect(foldCoveredRoots(['a', 'a', 'b', 'a'], new Map())).toEqual(['a', 'b'])
})
