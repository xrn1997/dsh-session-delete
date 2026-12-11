// 主 subject：`src/server/routes/read-models.ts`。文件按主 subject 落位（目录与 `src/` 严格 1:1 镜像）。
import { describe, expect, it } from 'vitest'
import { projectRankTableOf } from '../../../src/server/routes/read-models.js'

describe('projectRankTableOf', () => {
  it('按宿主顺序给项目目录编位；重复目录取最先出现的位置', async () => {
    const ranks = await projectRankTableOf({ projectOrder: async () => ['--b--', '--a--', '--b--'] })
    expect([...ranks]).toEqual([
      ['--b--', 0],
      ['--a--', 1],
    ])
  })

  it('顺序为空 ⇒ 空表（没有序位，不是 0）', async () => {
    expect([...(await projectRankTableOf({ projectOrder: async () => [] }))]).toEqual([])
  })
})
