/**
 * Node 半行为级集成：多 id 批量写从 exact Fetch 路由入口发起，落地面是生产分发器 + 真盘目录与清册。
 *
 * 覆盖「一次请求带多条 id」的 delete / restore / purge 往返，而不是直接调动词函数；单条与批量共用
 * `/apply` 一条执行路径，失败逐条回执不连坐的语义仍归 batch 单测。
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { trashDirOf } from '../../../src/server/services/trash/entry.js'
import { ROUTES } from '../../../src/shared/routes.js'
import type { ApplyOutcome } from '../../../src/shared/wire.js'
import { createWorld, entryOutcomeOf, okValue, purgeOutcomeOf, type IntegrationWorld } from './support/api.js'
import {
  PROJECT_DIR,
  TITLE,
  WORKSPACE_ID,
  namesIn,
  pathExists,
  seedSession,
  trashRootOfHome,
  type SessionSpec,
} from './support/world.js'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

async function world(specs: readonly SessionSpec[]): Promise<IntegrationWorld> {
  const byId = new Map(specs.map((spec) => [spec.sessionId, spec]))
  const made = await createWorld({
    host: {
      projectDirOf: (sessionId) => byId.get(sessionId)?.projectDir ?? PROJECT_DIR,
      workspaceOf: () => WORKSPACE_ID,
      title: TITLE,
    },
  })
  worlds.push(made)
  return made
}

function sessionOf(sessionId: string): SessionSpec {
  return { sessionId, projectDir: PROJECT_DIR, workspaceId: WORKSPACE_ID }
}

describe('集成 · 批量写从路由入口走完真盘闭环', () => {
  it('一次 /apply 移入两条 → 一次恢复两条：目录与清单同步来回', async () => {
    const specs = [sessionOf('session-a'), sessionOf('session-b')]
    const w = await world(specs)
    const dirs = new Map<string, string>()
    for (const spec of specs) dirs.set(spec.sessionId, await seedSession(w.home, spec))

    const deleted = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: ['session-a', 'session-b'] },
      }),
    ) as ApplyOutcome[]
    expect(deleted.map((outcome) => outcome.id)).toEqual(['session-a', 'session-b'])
    const entries = deleted.map((outcome) => entryOutcomeOf(outcome))
    expect((await w.list()).map((row) => row.sessionId).sort()).toEqual(['session-a', 'session-b'])
    for (const sessionId of dirs.keys()) expect(await pathExists(dirs.get(sessionId) as string)).toBe(false)

    const restored = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'restore', ids: entries.map((entry) => entry.id) },
      }),
    ) as ApplyOutcome[]
    expect(restored.map((outcome) => outcome.id)).toEqual(entries.map((entry) => entry.id))
    expect(await w.list()).toEqual([])
    for (const dir of dirs.values()) expect(await pathExists(dir)).toBe(true)
  })

  it('一次 /apply 彻底删除两条：清册与目录一起收口', async () => {
    const specs = [sessionOf('session-a'), sessionOf('session-b')]
    const w = await world(specs)
    for (const spec of specs) await seedSession(w.home, spec)
    const deleted = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'delete', ids: ['session-a', 'session-b'] },
      }),
    ) as ApplyOutcome[]
    const ids = deleted.map((outcome) => entryOutcomeOf(outcome).id)

    const purged = okValue(
      await w.request(ROUTES.apply.path, { method: 'POST', body: { action: 'purge', ids } }),
    ) as ApplyOutcome[]
    expect(purged).toHaveLength(2)
    const stats = purged.map((outcome) => purgeOutcomeOf(outcome))
    expect(stats.reduce((sum, row) => sum + row.removed, 0)).toBe(2)
    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    for (const id of ids) expect(await pathExists(trashDirOf(id, w.home))).toBe(false)
    expect(await pathExists(join(w.home, 'sessions'))).toBe(true)
    expect(await namesIn(trashRootOfHome(w.home))).toEqual([])
  })
})
