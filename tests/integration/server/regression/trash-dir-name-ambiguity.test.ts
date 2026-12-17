/**
 * 回归：历史回收站目录名含字面转义串（如 `session-a~0041`）时，若清册缺失、对账又因日志头损坏重建不出行，
 * 保护面仍按原始目录段与解码后的 id 双候选保护父会话：子会话不进无主清理候选，投影缓存不被误清，
 * 真正无主的数据照常清理。走真实路由入口与真盘目录。
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { makeEntryId, trashDirOf } from '../../../../src/server/services/trash/entry.js'
import type { SessionIdentity } from '../../../../src/server/adapters/ports/host-port.js'
import { ROUTES } from '../../../../src/shared/routes.js'
import type {
  ApplyOutcome,
  OrphanReportWire,
  ProjectionCacheCleanupWire,
  ProjectionCacheOrphanReportWire,
} from '../../../../src/shared/wire.js'
import { createWorld, okValue, type IntegrationWorld } from '../support/api.js'
import { PROJECT_DIR, TITLE, WORKSPACE_ID, pathExists, seedFile, seedSession, sessionDirOf } from '../support/world.js'

/** 历史原始目录段（旧版直接拿原始 id 当目录名）与按新规则解码出的 id。`~0041` = 'A'。 */
const AMBIGUOUS_RAW = 'session-a~0041'
const AMBIGUOUS_DECODED = 'session-aA'
const CACHE_ORPHAN = 'session-cache-orphan'

const worlds: IntegrationWorld[] = []
afterEach(async () => {
  for (const world of worlds.splice(0).reverse()) await world.cleanup()
})

describe('集成 · 历史回收站目录名歧义下的清理保护', () => {
  it('目录名歧义 + Ledger 缺失 + 对账失败：子会话与投影缓存受保护，真正无主的数据照常清理', async () => {
    const corpus: SessionIdentity[] = [
      { sessionId: 'session-child', parentSessionId: AMBIGUOUS_RAW, projectDir: PROJECT_DIR, subagent: true },
      { sessionId: 'session-orphan', parentSessionId: 'session-gone', projectDir: PROJECT_DIR, subagent: true },
    ]
    const w = await createWorld({
      host: {
        corpus,
        projectDirOf: () => PROJECT_DIR,
        workspaceOf: () => WORKSPACE_ID,
        title: TITLE,
        projectionCache: [AMBIGUOUS_RAW, AMBIGUOUS_DECODED, CACHE_ORPHAN],
      },
    })
    worlds.push(w)

    const childSpec = { sessionId: 'session-child', projectDir: PROJECT_DIR }
    const orphanSpec = { sessionId: 'session-orphan', projectDir: PROJECT_DIR }
    const childDir = await seedSession(w.home, childSpec)
    const orphanDir = await seedSession(w.home, orphanSpec)

    // 清册里没有这条历史条目的行，日志头损坏使对账也重建不出行：目录是唯一的外部真相。
    const legacyEntryId = makeEntryId(w.clock.value, AMBIGUOUS_RAW)
    const legacyDir = trashDirOf(legacyEntryId, w.home)
    await seedFile(join(legacyDir, 'session.v4.jsonl.zstd'), Buffer.from('corrupt-log-header'))

    // 对账跳过读不出的历史目录：清册保持为空，目录仍在。
    expect(await w.list()).toEqual([])
    expect(await w.manifest.list()).toEqual([])
    expect(await pathExists(legacyDir)).toBe(true)

    // 无主子会话报告：歧义目录保护原始父 id 与解码 id 的父会话，只报真正无主的那条。
    const orphanReport = okValue(await w.request(ROUTES.orphans.path)) as OrphanReportWire
    expect(orphanReport.roots).toEqual(['session-orphan'])
    expect(orphanReport.totalSessions).toBe(1)

    // 点名歧义父对应的孩子清理：not-found，子会话目录与历史回收站目录都原样保留。
    const refused = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'orphan-clean', ids: ['session-child'] },
      }),
    ) as ApplyOutcome[]
    expect(refused[0]).toMatchObject({
      id: 'session-child',
      action: 'orphan-clean',
      ok: false,
      error: { code: 'sessiondelete/not-found' },
    })
    expect(await pathExists(childDir)).toBe(true)
    expect(await pathExists(legacyDir)).toBe(true)

    // 真正无主的子会话仍能正常清理。
    const cleaned = okValue(
      await w.request(ROUTES.apply.path, {
        method: 'POST',
        body: { action: 'orphan-clean', ids: ['session-orphan'] },
      }),
    ) as ApplyOutcome[]
    expect(cleaned[0]).toMatchObject({ id: 'session-orphan', action: 'orphan-clean', ok: true })
    expect(await pathExists(orphanDir)).toBe(false)
    expect(await pathExists(childDir)).toBe(true)
    expect(await pathExists(sessionDirOf(w.home, childSpec))).toBe(true)

    // 投影缓存：原始段与解码 id 的缓存都受保护，真正孤儿缓存照报并清掉。
    const cacheReport = okValue(await w.request(ROUTES.projectionOrphans.path)) as ProjectionCacheOrphanReportWire
    expect(cacheReport).toEqual({ count: 1 })
    const cacheClean = okValue(
      await w.request(ROUTES.projectionClean.path, { method: 'POST', body: {} }),
    ) as ProjectionCacheCleanupWire
    expect(cacheClean).toEqual({ removed: 1, failed: 0 })
    expect(w.host.dropProjectionCache).toHaveBeenCalledWith([CACHE_ORPHAN])
  })
})
