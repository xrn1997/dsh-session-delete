// 浏览器半的取数通道（路径 / 方法 / 请求体投影 + 唯一下落 + 探测）
//
// 这一层钉住的是**契约形状**：每个操作交回同一种落地面 `{ ok:true, value }` / `{ ok:false, failure }`；
// 失败**不抛**，也不再经过「raw 信封 → 展开 → 再归一」的分层。信封解析、401/403 原文、非信封诊断与
// 网络失败归一都在 `createHttpRemote` 这一条通道里完成。用例全部围绕这条契约，不触碰任何组件。
//
// 信封形状（`RemoteResult`）与失败形状（`RemoteFailure`）的家是两半共用的 `src/shared/wire.js`；
// 这里验的是**浏览器半对它们的使用**：解析、原文兜底、落地面。标记位判别（`isDSHRemoteError`）本文件
// 不再用到——浏览器半不抛失败、也不补标记，那条判别的用例住在 `tests/integration/server/contract/routes.test.ts`。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type TrashEntryWire } from '../../../src/shared/wire.js'
import {
  ATTACHMENT_SCOPE_HEADER,
  JSON_BODY_MAX_BYTES,
  PARAMS,
  ROUTES,
  OFFICIAL_SESSION_DELETE_API_PREFIX,
} from '../../../src/shared/routes.js'
import {
  createHttpRemote,
  applyFitsRequest,
  probeChannel,
  CHANNEL_SHAPE_MESSAGE,
  type RemoteOutcome,
  type SessionDeleteRemote,
  type TrashDetailLike,
} from '../../../src/client/api/remote.js'
import { pick } from '../../support/fixture.js'

it('移入名单按包含确认范围的整份 JSON 计 UTF-8 字节，恰好到上限仍可提交', () => {
  const guard = { extraIds: [], ownedIds: ['界'], integrationGroups: ['对话'], integrationRevision: 'a'.repeat(64) }
  const body = JSON.stringify({ action: 'delete', ids: ['界'], filterGuard: guard })
  const padding = 'a'.repeat(JSON_BODY_MAX_BYTES - new TextEncoder().encode(body).byteLength)
  expect(applyFitsRequest('delete', ['界' + padding], guard)).toBe(true)
  expect(applyFitsRequest('delete', ['界' + padding + 'a'], guard)).toBe(false)
})

/** 齐全的回收站单条详情：信封判形要求基座字段到场（少一格 ⇒ 通道按形状不对落地）。 */
const DETAIL_VALUE: TrashDetailLike = {
  entryId: 'e1',
  cwd: 'C:/p',
  createdAt: 1,
  lastActivity: 2,
  logTitle: '',
  models: [],
  turnCount: 0,
  userMessageCount: 0,
  assistantMessageCount: 0,
  toolCallCount: 0,
  injectedCount: 0,
  blocks: [],
  olderCursor: null,
}

/** `restore` 成功支的线上行：`TrashEntryWire` 的八格。 */
const RESTORED_ROW: TrashEntryWire = {
  id: 'e1',
  sessionId: 'session-e1',
  projectDir: '--p--',
  workspaceId: 'ws',
  wasArchived: false,
  deletedAt: 1,
  title: '恢复回来的会话',
  sizeBytes: 1,
}

import { trashRow, orphanReport } from '../support/fixtures.js'

const LIST_ROW = trashRow({ ...RESTORED_ROW, groupBytes: 1 })

afterEach(() => {
  // 断言失败时也把 fetch 还原；否则下一条用例会拿着上一条的 stub 跑（新增用例不再依赖 finally）。
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 一次落地面 → 失败原文；成功即用例前提不成立，直接炸掉。 */
async function failureMessage(run: Promise<RemoteOutcome<unknown>>): Promise<string> {
  const outcome = await run
  if (outcome.ok) throw new Error('这一趟应当失败')
  return outcome.failure.message
}

describe('createHttpRemote · 文档挂载点', () => {
  it('JSON 段的 fetch 都保留 document.baseURI 的挂载点', async () => {
    // 这条只钉路径：假 fetch 回同一个 `[]`，多数段的形状判形会按失败落地并留 warn——收掉噪音。
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    vi.spyOn(document, 'baseURI', 'get').mockReturnValue('http://host/dsh/')
    const paths: string[] = []
    vi.stubGlobal('fetch', async (path: string) => {
      paths.push(path)
      return new Response(JSON.stringify({ ok: true, value: [] }), {
        headers: { 'content-type': 'application/json' },
      })
    })

    const remote = createHttpRemote()
    await remote.list()
    await remote.ping()
    await remote.scanOrphans()
    await remote.scanAttachmentOrphans()
    await remote.cleanAttachmentOrphans()
    await remote.scanProjectionCacheOrphans()
    await remote.cleanProjectionCacheOrphans()
    await remote.detail('e1')
    await remote.entry('e1')
    await remote.archiveList()
    await remote.archiveDetail('session-a')
    await remote.filterPreview({ unownedOnly: true })
    await remote.applyOutcomes('purge', ['e1'], { purgeRevisions: [LIST_ROW.purgeRevision] })
    await remote.emptyTrash('l'.repeat(43))
    await remote.progress()

    expect(paths).toEqual([
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.list.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.ping.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.orphans.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.attachmentOrphans.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.attachmentClean.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.projectionOrphans.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.projectionClean.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.detail.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.entry.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.archiveList.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.archiveDetail.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.filterPreview.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.apply.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.empty.path}`,
      `/dsh${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.progress.path}`,
    ])
  })
})

describe('createHttpRemote · detail 那一趟（各段里的 `POST /detail`）', () => {
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('POST 到 /detail，请求体是 { entryId }；带游标时多一格 before（字段名与 Node 半同源）', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope(DETAIL_VALUE)
    })
    await expect(createHttpRemote().detail('e1')).resolves.toMatchObject({ ok: true })
    await expect(createHttpRemote().detail('e1', 12)).resolves.toMatchObject({ ok: true })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.detail.path}`)
    expect(pick(calls, 0).init?.method).toBe('POST')
    // 本仓只以 string 体调 fetch（remote.ts 里 body 一律 JSON.stringify）；用 typeof 证明收窄而不是
    // String()，免得对象经 String 折成 '[object Object]' 还蒙着解析下一步。
    const firstBody = pick(calls, 0).init?.body
    if (typeof firstBody !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof firstBody}`)
    expect(JSON.parse(firstBody)).toEqual({ [PARAMS.entryId]: 'e1' })
    const secondBody = pick(calls, 1).init?.body
    if (typeof secondBody !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof secondBody}`)
    expect(JSON.parse(secondBody)).toEqual({ [PARAMS.entryId]: 'e1', [PARAMS.before]: 12 })
    vi.unstubAllGlobals()
  })

  it('通道把失败支原样交回落地面，码与原文都不丢（详情读失败要能原样上屏）', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            ok: false,
            error: { code: 'sessiondelete/io', message: '读会话日志失败：第 2 帧解压失败' },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    )
    await expect(createHttpRemote().detail('e1')).resolves.toEqual({
      ok: false,
      failure: { code: 'sessiondelete/io', message: '读会话日志失败：第 2 帧解压失败' },
    })
    vi.unstubAllGlobals()
  })
})

describe('createHttpRemote · entry 那一趟（`POST /entry`）', () => {
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('POST 到 /entry，请求体是 { entryId }，成功值是清册行', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope(RESTORED_ROW)
    })
    await expect(createHttpRemote().entry('e1')).resolves.toEqual({ ok: true, value: RESTORED_ROW })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.entry.path}`)
    expect(pick(calls, 0).init?.method).toBe('POST')
    const body = pick(calls, 0).init?.body
    if (typeof body !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof body}`)
    expect(JSON.parse(body)).toEqual({ [PARAMS.entryId]: 'e1' })
    vi.unstubAllGlobals()
  })
})

describe('probeChannel · 唯一 /api 通道', () => {
  /** 失败路径会 `console.warn` 留诊断；这些用例只关心入口出不出，别把警告刷进测试输出。 */
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })
  new Response(JSON.stringify({ ok: false, error: { code: 'host/unknown', message: 'no such route' } }), {
    headers: { 'content-type': 'application/json' },
  })

  it('ping 回 pong ⇒ 通道在，且只打官方 /api 路径', async () => {
    const paths: string[] = []
    vi.stubGlobal('fetch', async (path: string) => {
      paths.push(path)
      return envelope('pong')
    })
    await expect(probeChannel(createHttpRemote())).resolves.toBe(true)
    expect(paths).toEqual([`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.ping.path}`])
  })

  // 判据是 `ping` 的读数，不是 `ok` 布尔：`/api` 网关对未命中的路径也可能回 `ok:true` 形状的 JSON。
  it('回 ok:true 但不是 pong ⇒ 不是本插件的路由', async () => {
    vi.stubGlobal('fetch', async () => envelope('ok'))
    await expect(probeChannel(createHttpRemote())).resolves.toBe(false)
  })

  it('401 是身份缺失 ⇒ 入口不出现', async () => {
    vi.stubGlobal('fetch', async () => new Response('unauthorized', { status: 401 }))
    await expect(probeChannel(createHttpRemote())).resolves.toBe(false)
  })

  it('401/403 纯文本翻成两条固定原文，不冒充「回的不是信封」', async () => {
    vi.stubGlobal('fetch', async () => new Response('unauthorized', { status: 401 }))
    expect(await failureMessage(createHttpRemote().list())).toMatch(/宿主的 Web 身份/)
    vi.stubGlobal('fetch', async () => new Response('forbidden', { status: 403 }))
    expect(await failureMessage(createHttpRemote().list())).toBe('非受信来源')
  })
})

describe('createHttpRemote · 非信封 JSON 的诊断（issue #8 第 1 条）', () => {
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

  it('中间层回 {} 或 {"error":"…"} 时：落「回的不是信封」，不是 TypeError、不是 "undefined" 上屏', async () => {
    for (const body of [{}, { error: 'boom' }, { ok: 'yes', value: 1 }]) {
      vi.stubGlobal('fetch', async () => json(body))
      expect(await failureMessage(createHttpRemote().list())).toMatch(/取数通道回的不是信封/)
      vi.unstubAllGlobals()
    }
  })

  it('信封对但值形状不对（行集少必备格 / 值不是数组）⇒ 落固定中文诊断，不喂给组件', async () => {
    // 形状不对会在通道里留一条 console.warn（诊断线索）；这里只钉落地面，收掉噪音。
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    for (const value of [[{ id: 'a' }], { rows: [LIST_ROW] }, null]) {
      vi.stubGlobal('fetch', async () => json({ ok: true, value }))
      await expect(createHttpRemote().list()).resolves.toEqual({
        ok: false,
        failure: { code: 'client/unknown', message: CHANNEL_SHAPE_MESSAGE },
      })
      vi.unstubAllGlobals()
    }
  })

  it('{ok:false,error:{code,message}} 仍是落地（返回不抛）', async () => {
    vi.stubGlobal('fetch', async () => json({ ok: false, error: { code: 'sessiondelete/io', message: '读清单失败' } }))
    await expect(createHttpRemote().list()).resolves.toMatchObject({ ok: false })
    vi.unstubAllGlobals()
  })
})

describe('createHttpRemote · orphans 那一趟（各段里的 `GET /orphans`）', () => {
  const report = orphanReport()
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('GET 到 /orphans，不带 body；成功信封原样展开成报告', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope(report)
    })
    await expect(createHttpRemote().scanOrphans()).resolves.toEqual({ ok: true, value: report })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.orphans.path}`)
    expect(pick(calls, 0).init?.method).toBe('GET')
    expect(pick(calls, 0).init?.body).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('通道把失败支原样交回：扫描失败不许折成"零条残留"', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ ok: false, error: { code: 'sessiondelete/io', message: 'sessionQuery 不在' } }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    await expect(createHttpRemote().scanOrphans()).resolves.toEqual({
      ok: false,
      failure: { code: 'sessiondelete/io', message: 'sessionQuery 不在' },
    })
    vi.unstubAllGlobals()
  })
})

// 2026-10-27 孤儿附件：报告是纯读（GET），清理是聚合写（POST）。两段都回 JSON 信封，
// 失败按 `RemoteOutcome` 交回调用方（ADR-0053）——与其余段同一条契约。
describe('createHttpRemote · 孤儿附件两段（各段里的 `GET /attachment-orphans` / `POST /attachment-clean`）', () => {
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('仅永久删除与附件维护声明附件范围，仅确认缓存时明确收窄', async () => {
    const scopes: Array<string | null> = []
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      scopes.push(new Headers(init.headers).get(ATTACHMENT_SCOPE_HEADER))
      return new Response(JSON.stringify({ ok: false, error: { code: 'sessiondelete/io', message: 'test' } }))
    })
    const remote = createHttpRemote()
    await remote.applyOutcomes('delete', ['session-a'])
    await remote.applyOutcomes('restore', ['e1'])
    await remote.applyOutcomes('purge', ['e1'], { purgeRevisions: [LIST_ROW.purgeRevision] })
    await remote.applyOutcomes('orphan-clean', ['session-b'], {
      purgeRevisions: orphanReport(['session-b']).purgeRevisions,
    })
    await remote.emptyTrash('l'.repeat(43))
    await remote.scanAttachmentOrphans()
    await remote.cleanAttachmentOrphans()
    await remote.cleanAttachmentOrphans('cache-only')
    expect(scopes).toEqual([null, null, ...Array<string>(5).fill('images-files-cache'), 'cache-only'])
  })

  it('报告 GET 到 /attachment-orphans，不带 body；成功信封原样展开', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    const report = { count: 106, totalBytes: 29_150_413, items: [] }
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope(report)
    })
    await expect(createHttpRemote().scanAttachmentOrphans()).resolves.toEqual({ ok: true, value: report })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.attachmentOrphans.path}`)
    expect(pick(calls, 0).init?.method).toBe('GET')
    expect(pick(calls, 0).init?.body).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('两段的失败都以落地面交回，码与原文不丢', async () => {
    const report = { count: 3, totalBytes: 300, items: [] }
    vi.stubGlobal('fetch', async (path: string) => {
      if (path.endsWith(ROUTES.attachmentOrphans.path)) return envelope(report)
      return envelope({ removed: 2, freedBytes: 200, failed: 0 })
    })
    const remote = createHttpRemote()
    await expect(remote.scanAttachmentOrphans()).resolves.toEqual({ ok: true, value: report })
    await expect(remote.cleanAttachmentOrphans()).resolves.toEqual({
      ok: true,
      value: { removed: 2, freedBytes: 200, failed: 0 },
    })

    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ ok: false, error: { code: 'sessiondelete/io', message: '引用源读不出' } }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    const failure = { ok: false, failure: { code: 'sessiondelete/io', message: '引用源读不出' } }
    await expect(remote.scanAttachmentOrphans()).resolves.toEqual(failure)
    await expect(remote.cleanAttachmentOrphans()).resolves.toEqual(failure)
    vi.unstubAllGlobals()
  })
})

describe('createHttpRemote · 批量动作与逐条回执', () => {
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('批量恢复按勾选顺序发送动作和条目 ID', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope([{ id: 'e1', action: 'restore', ok: true, value: RESTORED_ROW }])
    })
    await expect(createHttpRemote().applyOutcomes('restore', ['e1', 'e2'])).resolves.toMatchObject({ ok: true })
    expect(calls).toHaveLength(1)
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.apply.path}`)
    expect(pick(calls, 0).init?.method).toBe('POST')
    const applyBody = pick(calls, 0).init?.body
    if (typeof applyBody !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof applyBody}`)
    expect(JSON.parse(applyBody)).toEqual({ [PARAMS.action]: 'restore', [PARAMS.ids]: ['e1', 'e2'] })
    vi.unstubAllGlobals()
  })

  it('查码只发清单码，提交时按勾选顺序配对条目与版本', async () => {
    const selectionCode = 'K7M9-X2PF'
    const selection = { total: 1, entries: [{ id: 'e1', deletedAt: 123 }] }
    const calls: unknown[] = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      if (typeof init.body === 'string') calls.push([path, init.method, JSON.parse(init.body)])
      return envelope(path.endsWith(ROUTES.purgeSelection.path) ? selection : [])
    })
    const remote = createHttpRemote()
    await expect(remote.purgeSelection(selectionCode)).resolves.toEqual({ ok: true, value: selection })
    expect(calls).toEqual([
      [OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.purgeSelection.path, 'POST', { selectionCode }],
    ])
    const other = trashRow({ id: 'e2' })
    await remote.applyOutcomes('purge', ['e2', 'e1'], {
      selectionCode,
      purgeRevisions: [other.purgeRevision, LIST_ROW.purgeRevision],
    })
    expect(pick(calls, 1)).toEqual([
      OFFICIAL_SESSION_DELETE_API_PREFIX + ROUTES.apply.path,
      'POST',
      {
        action: 'purge',
        ids: ['e2', 'e1'],
        selectionCode,
        purgeRevisions: [other.purgeRevision, LIST_ROW.purgeRevision],
      },
    ])
  })

  it('超过字节预算时保留勾选与版本的顺序，后续请求失败不抹去已完成的回执', async () => {
    const ids = Array.from({ length: 5 }, (_, index) => String(index) + '界'.repeat(95_000))
    const purgeRevisions = ids.map((_, index) => String(index).repeat(43))
    const posted: string[] = []
    const sent: string[] = []
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('期望 JSON 请求体')
      expect(new TextEncoder().encode(init.body).byteLength).toBeLessThanOrEqual(JSON_BODY_MAX_BYTES)
      const body = JSON.parse(init.body) as { ids: string[]; purgeRevisions: string[] }
      const offset = posted.length
      posted.push(...body.ids)
      sent.push(...body.purgeRevisions)
      if (offset > 0) return new Response(null, { status: 503 })
      return envelope(body.ids.map((id) => ({ id, action: 'purge', ok: true, value: { removed: 1, freedBytes: 2 } })))
    })
    const result = await createHttpRemote().applyOutcomes('purge', ids, { purgeRevisions })
    expect(posted.length).toBeGreaterThan(1)
    expect(posted.every((id, index) => id === ids[index] && sent[index] === purgeRevisions[index])).toBe(true)
    if (!result.ok) throw new Error(result.failure.message)
    expect(result.value.map(({ id }) => id[0])).toEqual(['0', '1', '2', '3', '4'])
    expect(pick(result.value, 0).ok).toBe(true)
    expect(pick(result.value, 4).ok).toBe(false)
  })

  it('维护移入随请求发送确认过的随行会话和工作区范围', async () => {
    const bodies: unknown[] = []
    vi.stubGlobal('fetch', async (_path: string, init: RequestInit) => {
      if (typeof init.body === 'string') bodies.push(JSON.parse(init.body))
      return envelope([])
    })
    const filterGuard = { extraIds: ['kid'], ownedIds: ['kid'] }
    await createHttpRemote().applyOutcomes('delete', ['root'], filterGuard)
    expect(bodies).toEqual([{ action: 'delete', ids: ['root'], filterGuard }])
  })

  it('清空仅提交清单给出的全表版本，载荷大小与条目数无关', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope({ removed: 3, freedBytes: 1 })
    })
    const revision = 'z'.repeat(43)
    await expect(createHttpRemote().emptyTrash(revision)).resolves.toMatchObject({
      ok: true,
      value: { removed: 3 },
    })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.empty.path}`)
    expect(pick(calls, 0).init?.body).toBe(JSON.stringify({ revision }))
    vi.unstubAllGlobals()
  })

  it('通道：批量里单条的失败**不 throw**（它住在 outcome 里）', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            value: [
              { id: 'a', action: 'restore', ok: true, value: { ...RESTORED_ROW, id: 'a' } },
              {
                id: 'b',
                action: 'restore',
                ok: false,
                error: { code: 'sessiondelete/project-missing', message: '原项目目录已不存在' },
              },
            ],
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    )
    const remote = createHttpRemote()
    const result = await remote.applyOutcomes('restore', ['a', 'b'])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.map((o) => o.ok)).toEqual([true, false])
    expect(result.value[1]).toMatchObject({
      ok: false,
      error: { code: 'sessiondelete/project-missing', message: '原项目目录已不存在' },
    })
    vi.unstubAllGlobals()
  })

  it('整次调用没办成（顶层 ok:false）时批量口交回同一个失败', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(JSON.stringify({ ok: false, error: { code: 'sessiondelete/io', message: '方法不允许' } }), {
          headers: { 'content-type': 'application/json' },
        }),
    )
    const remote = createHttpRemote()
    const failure = { ok: false, failure: { code: 'sessiondelete/io', message: '方法不允许' } }
    await expect(remote.applyOutcomes('purge', ['a'])).resolves.toEqual(failure)
    vi.unstubAllGlobals()
  })
})

describe('取数通道探测：一次往返 + 5s 上限', () => {
  const rawOf = (ping: (signal?: AbortSignal) => Promise<unknown>): SessionDeleteRemote =>
    ({ ping }) as unknown as SessionDeleteRemote

  it('成功回 pong 才真', async () => {
    const ping = vi.fn(async (_signal?: AbortSignal) => ({ ok: true as const, value: 'pong' }))
    await expect(probeChannel(rawOf(ping))).resolves.toBe(true)
    expect(ping).toHaveBeenCalledTimes(1)
  })

  it('失败信封 / 非 pong 都按不可用，且只探一次，并在 console 留下原因', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const failure = vi.fn(async (_signal?: AbortSignal) => ({
      ok: false as const,
      failure: { code: 'sessiondelete/io', message: 'x' },
    }))
    await expect(probeChannel(rawOf(failure))).resolves.toBe(false)
    expect(failure).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('入口不注册'), 'sessiondelete/io', 'x')

    const wrong = vi.fn(async (_signal?: AbortSignal) => ({ ok: true as const, value: 'nope' }))
    await expect(probeChannel(rawOf(wrong))).resolves.toBe(false)
    expect(wrong).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('不是 pong'), 'nope')
  })

  it('超时：AbortSignal 被 abort，回 false，不重试，并留下诊断', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const ping = vi.fn(
      (signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              reject(new Error('aborted'))
            },
            { once: true },
          )
        }),
    )
    await expect(probeChannel(rawOf(ping), { timeoutMs: 5 })).resolves.toBe(false)
    expect(ping).toHaveBeenCalledTimes(1)
    expect(ping.mock.calls[0]?.[0]?.aborted).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('打不通'), expect.any(Error))
  })
})

describe('createHttpRemote · 归档两趟（`GET /archive-list` / `POST /archive-detail`）', () => {
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('archiveList 趟：GET /archive-list，无体', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope({ available: true, rows: [], totalBytes: 0, missingSizeCount: 0 })
    })
    await expect(createHttpRemote().archiveList()).resolves.toMatchObject({ ok: true })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.archiveList.path}`)
    expect(pick(calls, 0).init?.method).toBe('GET')
    expect(pick(calls, 0).init?.body).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('archiveDetail 趟：POST /archive-detail，体带 sessionId、可选 before 与只读根', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope({
        ...DETAIL_VALUE,
        sessionId: 'session-a',
        archived: true,
      })
    })
    await expect(createHttpRemote().archiveDetail('session-a')).resolves.toMatchObject({ ok: true })
    await expect(createHttpRemote().archiveDetail('session-a', 7)).resolves.toMatchObject({ ok: true })
    await expect(createHttpRemote().archiveDetail('kid-1', undefined, 'session-a')).resolves.toMatchObject({ ok: true })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.archiveDetail.path}`)
    expect(pick(calls, 0).init?.method).toBe('POST')
    const firstBody = pick(calls, 0).init?.body
    if (typeof firstBody !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof firstBody}`)
    expect(JSON.parse(firstBody)).toEqual({ [PARAMS.sessionId]: 'session-a' })
    const secondBody = pick(calls, 1).init?.body
    if (typeof secondBody !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof firstBody}`)
    expect(JSON.parse(secondBody)).toEqual({ [PARAMS.sessionId]: 'session-a', [PARAMS.before]: 7 })
    const thirdBody = pick(calls, 2).init?.body
    if (typeof thirdBody !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof firstBody}`)
    expect(JSON.parse(thirdBody)).toEqual({ [PARAMS.sessionId]: 'kid-1', [PARAMS.rootSessionId]: 'session-a' })
    vi.unstubAllGlobals()
  })
})

describe('createHttpRemote · 冷标题补暖两趟（`POST /row-titles` / `POST /projection-warm`）', () => {
  const envelope = (value: unknown) =>
    new Response(JSON.stringify({ ok: true, value }), { headers: { 'content-type': 'application/json' } })

  it('rowTitles 趟：POST /row-titles，体只带 ids；旧宿主 available:false 原样过线', async () => {
    const calls: Array<{ path: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      calls.push({ path, init })
      return envelope({ available: true, rows: [{ sessionId: 's1', title: '甲' }] })
    })
    await expect(createHttpRemote().rowTitles(['s1', 's2'])).resolves.toMatchObject({ ok: true })
    expect(pick(calls, 0).path).toBe(`${OFFICIAL_SESSION_DELETE_API_PREFIX}${ROUTES.rowTitles.path}`)
    expect(pick(calls, 0).init?.method).toBe('POST')
    const body = pick(calls, 0).init?.body
    if (typeof body !== 'string') throw new Error(`期望请求体是字符串，实得 ${typeof body}`)
    expect(JSON.parse(body)).toEqual({ [PARAMS.ids]: ['s1', 's2'] })
    vi.unstubAllGlobals()
  })
})

// 2026-11 修复：单次往返必须有上限——半开连接 / 卡住的宿主不把 `activate` 与每个动作永远吊着。
// 缺省上限 30s；测试用 `createHttpRemote({ timeoutMs })` 把这一支跑到墙上时间之外。

// 2026-11 写入进度：`GET /progress` 是纯读小段（写在飞时轮询也要立刻回，不进到达序链）。
// 通道契约与其余段同一条：信封解析、值判形、失败原样交回；这里钉 progress 自己的两形与坏形状支。
