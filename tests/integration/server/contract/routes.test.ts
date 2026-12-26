/**
 * 段名契约矩阵：从 `ROUTES` 与 `BODY_SCHEMAS` 派生，替掉逐段手写的 witness。
 *
 * 这一层只钉**边界**：注册面、方法闸、400、200 信封、成功值判形、二进制段与同源闸。
 * 段内部的业务语义不在这里重复——单条语义仍归各单元/集成用例；这里回答的是
 * 「加一段会不会漏声明、把写段写成读段、把 4xx 和 200 信封混掉」。
 *
 * 为什么用 exact Fetch 适配器而不是直接调 dispatcher：4xx 与 200 信封的落地在适配器里，
 * 直接调 dispatcher 只能看到抛错，看不到宿主真正收到的响应。
 */
import { describe, expect, it, vi } from 'vitest'
import { APPLY_ACTIONS, APPLY_ACTION_INDEX, isSlowApplyRequest } from '../../../../src/shared/apply-actions.js'
import { APPLY_VALUE_SCHEMAS } from '../../../../src/shared/apply-values.js'
import { REQUEST_TIMEOUT_MS, SLOW_REQUEST_TIMEOUT_MS } from '../../../../src/client/api/remote.js'
import {
  registerConnectionRoutes,
  type ConnectionFetchRouteLike,
} from '../../../../src/server/routes/connection-route.js'
import { createDispatcher } from '../../../../src/server/routes/dispatch.js'
import { makeConnectionService } from '../../../support/connection.js'
import { toWire } from '../../../../src/server/routes/read-models.js'
import { ROUTE_APPLY_ACTIONS, ROUTE_TABLE, routeOf } from '../../../../src/server/routes/route-table.js'
import { searchBodyOf, searchPreviewBodyOf } from '../../../../src/server/routes/search.js'
import { REQUIRED_ENTRY_FIELDS, type TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { decodeCursor, encodeCursor, hashQuery } from '../../../../src/server/services/trash/search-text.js'
import {
  SEARCH_QUERY_MAX,
  SESSION_DELETE_CODES,
  WIRE_VALUE_GUARDS,
  isDSHRemoteError,
  isRemoteResult,
  isWriteProgressWire,
} from '../../../../src/shared/wire.js'
import { TRASH_ROW_VALUE } from '../../../../src/shared/wire-values.js'
import {
  BODY_SCHEMAS,
  OFFICIAL_SESSION_DELETE_API_PREFIX,
  ROUTES,
  PARAMS,
  type ApplyAction,
  type RouteBody,
  type SearchBodyFields,
  type SearchPreviewBodyFields,
} from '../../../../src/shared/routes.js'
import { z } from 'zod'
import { createFakeDeps } from '../../../support/fake-deps.js'

const PREFIX = OFFICIAL_SESSION_DELETE_API_PREFIX

/** 每段的**合法最小请求**：只满足字段闸，不保证业务成功（业务结果归各自的用例）。 */
const SAMPLES: Readonly<Record<string, unknown>> = {
  detail: { entryId: 'missing-entry' },
  export: { entryId: 'missing-entry' },
  entry: { entryId: 'missing-entry' },
  apply: { action: 'count', ids: ['missing-id'] },
  releasePreview: { ids: ['missing-id'] },
  purgeSelection: { selectionCode: 'K7M9-X2PF' },
  archiveDetail: { sessionId: 'missing-session' },
  integrationDetail: { sessionId: 'missing-session', readKey: '0'.repeat(64) },
  cleanSegmentNotes: { groupId: 'missing-group', revision: '0'.repeat(64) },
  archiveExport: { sessionId: 'missing-session' },
  search: { query: 'contract' },
  archiveSearch: { query: 'contract' },
  searchPreview: { query: 'contract', rowId: 'missing-row', messageIndex: 0 },
  archiveSearchPreview: { query: 'contract', rowId: 'missing-row', messageIndex: 0 },
  filterPreview: { idPrefix: 'missing' },
  rowTitles: { ids: ['missing-id'] },
  projectionWarm: {},
}

interface Harness {
  readonly routes: Map<string, ConnectionFetchRouteLike>
  readonly dispose: () => Promise<void>
}

function makeHarness(): Harness {
  const { routes, service } = makeConnectionService()
  const { deps } = createFakeDeps()
  const dispose = registerConnectionRoutes(service, createDispatcher(deps))
  return { routes, dispose }
}

interface CallInit {
  readonly method?: string
  readonly body?: unknown
  readonly raw?: string
  readonly search?: string
  readonly headers?: Readonly<Record<string, string>>
}

interface CallResult {
  readonly status: number
  readonly contentType: string
  readonly text: string
}

/** 走真实适配器的 `route.fetch`：`Request` 由这里装，响应按字节读回（二进制段也能看）。 */
async function call(harness: Harness, segment: string, init: CallInit = {}): Promise<CallResult> {
  const route = harness.routes.get(`${PREFIX}${segment}`)
  if (route === undefined) throw new Error(`没有注册段：${segment}`)
  const payload = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body))
  const method = init.method ?? route.methods[0] ?? 'GET'
  const headers = payload === undefined ? init.headers : { 'content-type': 'application/json', ...init.headers }
  const response = await route.fetch(
    new Request(`http://dsh.internal${PREFIX}${segment}${init.search ?? ''}`, {
      method,
      ...(headers === undefined ? {} : { headers }),
      ...(payload === undefined ? {} : { body: payload }),
    }),
  )
  return {
    status: response.status,
    contentType: response.headers.get('content-type') ?? '',
    text: await response.text(),
  }
}

/** 信封的两种落地：`{ok:true,value}` 与 `{ok:false,error:{code,message}}`。 */
type Envelope = {
  readonly ok?: unknown
  readonly value?: unknown
  readonly error?: { readonly code?: unknown; readonly message?: unknown }
}

function envelopeOf(result: CallResult): Envelope {
  expect(result.contentType).toContain('application/json')
  const parsed: unknown = JSON.parse(result.text)
  expect(typeof parsed).toBe('object')
  return parsed as Envelope
}

function expectFailureEnvelope(result: CallResult, status?: number): void {
  if (status !== undefined) expect(result.status).toBe(status)
  const body = envelopeOf(result)
  expect(body.ok).toBe(false)
  const code = body.error?.code
  expect(typeof code).toBe('string')
  expect((code as string).startsWith('sessiondelete/')).toBe(true)
  expect(typeof body.error?.message).toBe('string')
}

/** 成功值判形：形状漂移在运行期是静默的，所以在边界再校一次。 */
function guardOf(name: string): ((value: unknown) => boolean) | undefined {
  return (WIRE_VALUE_GUARDS as Readonly<Record<string, (value: unknown) => boolean>>)[name]
}

const JSON_ROUTES: readonly (readonly [
  string,
  { readonly path: string; readonly method: string; readonly body: RouteBody },
])[] = Object.entries(ROUTES).filter(([name]) => name !== 'attachment')

function requiredOf(body: RouteBody): boolean {
  const schema = BODY_SCHEMAS[body]
  return schema !== null && !schema.safeParse({}).success
}

describe('段名契约 · 注册面', () => {
  it('ROUTES 的每一段都注册在 /api 前缀下，且方法与声明同值', async () => {
    const harness = makeHarness()
    expect(harness.routes.size).toBe(Object.keys(ROUTES).length)
    for (const [, route] of Object.entries(ROUTES)) {
      const registered = harness.routes.get(`${PREFIX}${route.path}`)
      expect(registered).toBeDefined()
      expect(registered?.methods).toEqual([route.method])
      expect(registered?.requestBody).toBe('buffered')
    }
    await harness.dispose()
  })

  it('未知段名回 404 + 失败信封；已注册段的方法不对回 405', async () => {
    const { deps } = createFakeDeps()
    const dispatch = createDispatcher(deps)
    await expect(
      dispatch({
        method: 'GET',
        rest: '/not-a-route',
        search: new URLSearchParams(),
        body: null,
      }),
    ).rejects.toMatchObject({ httpStatus: 404 })

    const harness = makeHarness()
    expectFailureEnvelope(await call(harness, ROUTES.list.path, { method: 'POST' }), 405)
    await harness.dispose()
  })

  it('请求体不是合法 JSON 回 400，而不是 500', async () => {
    const harness = makeHarness()
    expectFailureEnvelope(await call(harness, ROUTES.detail.path, { raw: '{' }), 400)
    expectFailureEnvelope(await call(harness, ROUTES.export.path, { body: { entryId: 'e1', mode: 'bad' } }), 400)
    expectFailureEnvelope(
      await call(harness, ROUTES.archiveExport.path, { body: { sessionId: 's1', mode: 'bad' } }),
      400,
    )
    await harness.dispose()
  })
})

describe('段名契约 · 逐段边界', () => {
  for (const [name, route] of JSON_ROUTES) {
    it(`${name}：方法 / 400 / 200 信封`, async () => {
      const harness = makeHarness()

      // 方法闸先于 body 读：写段用 GET、读段用 POST，都只该看到 405。
      const wrong = route.method === 'GET' ? 'POST' : 'GET'
      expectFailureEnvelope(await call(harness, route.path, { method: wrong }), 405)

      // 必填字段缺席是请求本身不对：400，而不是 200 + 失败信封。
      if (requiredOf(route.body)) {
        expectFailureEnvelope(await call(harness, route.path, { body: {} }), 400)
      }

      // 合法最小请求：200；成功与操作失败都是合法落地，成功值再过一次判形。
      const result = await call(harness, route.path, {
        ...(route.method === 'GET' ? {} : { body: SAMPLES[name] ?? {} }),
      })
      expect(result.status).toBe(200)
      const body = envelopeOf(result)
      expect(typeof body.ok).toBe('boolean')
      if (body.ok === false) {
        expectFailureEnvelope(result, 200)
      } else {
        const guard = guardOf(name)
        if (guard !== undefined) expect(guard(body.value)).toBe(true)
      }

      await harness.dispose()
    })
  }
})

describe('段名契约 · 附件段（唯一的二进制响应）', () => {
  const id = `sha256:${'0'.repeat(64)}`

  it('缺 id / kind 回 400；id 形状不对回 400', async () => {
    const harness = makeHarness()
    expectFailureEnvelope(await call(harness, ROUTES.attachment.path, { search: '?kind=image' }), 400)
    expectFailureEnvelope(await call(harness, ROUTES.attachment.path, { search: '?id=not-a-sha&kind=image' }), 400)
    expectFailureEnvelope(await call(harness, ROUTES.attachment.path, { search: `?id=${id}&kind=other` }), 400)
    await harness.dispose()
  })

  it('形状合法但对象不在 ⇒ 200 + 失败信封（请求本身没错）', async () => {
    const harness = makeHarness()
    expectFailureEnvelope(await call(harness, ROUTES.attachment.path, { search: `?id=${id}&kind=image` }), 200)
    await harness.dispose()
  })

  it('跨站来源被同源闸挡下：403 + 失败信封', async () => {
    const harness = makeHarness()
    expectFailureEnvelope(
      await call(harness, ROUTES.attachment.path, {
        search: `?id=${id}&kind=image`,
        headers: { 'sec-fetch-site': 'cross-site' },
      }),
      403,
    )
    await harness.dispose()
  })

  it('方法不对回 405', async () => {
    const harness = makeHarness()
    expectFailureEnvelope(
      await call(harness, ROUTES.attachment.path, { method: 'POST', search: `?id=${id}&kind=image` }),
      405,
    )
    await harness.dispose()
  })
})

describe('段名契约 · 声明面（纯度 / 读面 / body / response）', () => {
  it('段名表与路由表逐键对齐（路径就是键集）', () => {
    const declared = Object.values(ROUTES)
      .map((segment) => segment.path)
      .sort()
    expect(Object.keys(ROUTE_TABLE).sort()).toEqual(declared)
  })

  it('方法：每一段都投影自段名表（路由记录不另写一份）', () => {
    for (const [name, segment] of Object.entries(ROUTES)) {
      expect(`${name}:${routeOf(segment.path)?.method}`).toBe(`${name}:${segment.method}`)
    }
  })

  it('response：只有附件段是 binary，其余都是 json', () => {
    for (const segment of Object.values(ROUTES)) {
      const expected = segment.path === ROUTES.attachment.path ? 'binary' : 'json'
      expect(`${segment.path}:${routeOf(segment.path)?.response}`).toBe(`${segment.path}:${expected}`)
    }
  })

  it('body：只有 JSON 段预读请求体，其余 none（GET 一律不读，流只能消费一次）', () => {
    const jsonSegments = new Set<string>([
      ROUTES.apply.path,
      ROUTES.detail.path,
      ROUTES.export.path,
      ROUTES.entry.path,
      ROUTES.archiveDetail.path,
      ROUTES.integrationDetail.path,
      ROUTES.cleanSegmentNotes.path,
      ROUTES.archiveExport.path,
      ROUTES.search.path,
      ROUTES.archiveSearch.path,
      ROUTES.searchPreview.path,
      ROUTES.archiveSearchPreview.path,
      ROUTES.releasePreview.path,
      ROUTES.purgeSelection.path,
      ROUTES.filterPreview.path,
      ROUTES.rowTitles.path,
      ROUTES.projectionWarm.path,
    ])
    for (const segment of Object.values(ROUTES)) {
      const expected = jsonSegments.has(segment.path) ? 'json' : 'none'
      expect(`${segment.path}:${routeOf(segment.path)?.body}`).toBe(`${segment.path}:${expected}`)
    }
  })

  it('纯度：登记进链的写段与不进链的读段', () => {
    for (const path of [
      ROUTES.list.path,
      ROUTES.purgeSelection.path,
      ROUTES.empty.path,
      ROUTES.attachmentClean.path,
      ROUTES.cleanSegmentNotes.path,
      ROUTES.projectionClean.path,
      ROUTES.projectionWarm.path,
    ]) {
      expect(`${path}:${String(routeOf(path)?.purity)}`).toBe(`${path}:chained`)
    }
    for (const path of [
      ROUTES.ping.path,
      ROUTES.orphans.path,
      ROUTES.detail.path,
      ROUTES.export.path,
      ROUTES.entry.path,
      ROUTES.archiveExport.path,
      ROUTES.attachment.path,
      ROUTES.attachmentOrphans.path,
      ROUTES.projectionOrphans.path,
      ROUTES.progress.path,
    ]) {
      expect(`${path}:${String(routeOf(path)?.purity)}`).toBe(`${path}:pure`)
    }
  })

  it('/apply 纯度按动作：count 纯读，其余五个动作进链', () => {
    const purity = routeOf(ROUTES.apply.path)?.purity
    expect(typeof purity).toBe('function')
    const of = purity as (body: Record<string, unknown> | null) => string
    expect(of({ action: 'count' })).toBe('pure')
    for (const action of APPLY_ACTIONS.filter((item) => item !== 'count')) {
      expect(`${action}:${of({ action })}`).toBe(`${action}:chained`)
    }
    // 没有动作 / 动作不认识也判进链：那是直调纯度函数的防御支，线上在分发边界就 400。
    expect(of(null)).toBe('chained')
    expect(of({ action: 'nope' })).toBe('chained')
  })

  it('读面：list 进对账读、orphans / detail 拿 raw、pure 段不配 list', () => {
    expect(routeOf(ROUTES.list.path)?.read).toBe('list')
    expect(routeOf(ROUTES.empty.path)?.read).toBe('list')
    expect(routeOf(ROUTES.orphans.path)?.read).toBe('raw')
    expect(routeOf(ROUTES.detail.path)?.read).toBe('raw')
    expect(routeOf(ROUTES.export.path)?.read).toBe('raw')
    expect(routeOf(ROUTES.entry.path)?.read).toBe('raw')
    for (const segment of Object.values(ROUTES)) {
      const spec = routeOf(segment.path)
      if (spec?.purity === 'pure') expect(spec.read).not.toBe('list')
    }
  })

  it('未知段名与原型键稳定回 undefined（分发器据此 404，不误判成已知路由）', () => {
    for (const rest of ['/nope', '', 'constructor', 'toString', '__proto__']) {
      expect(routeOf(rest), rest).toBeUndefined()
    }
  })
})

describe('段名契约 · /apply 动作矩阵', () => {
  const ROW = {
    id: 'entry-x',
    sessionId: 'session-x',
    projectDir: '--p--',
    workspaceId: 'ws',
    wasArchived: false,
    deletedAt: 1,
    title: '会话',
    sizeBytes: 2,
  }
  const STATS = { removed: 2, freedBytes: 3, attachments: { removed: 1, freedBytes: 1, failed: 0 } }

  /** 动作 → 允许的成功值（独立期望表，不从被测 schema 反推）。 */
  const SAMPLES: Record<ApplyAction, readonly unknown[]> = {
    delete: [ROW, null],
    restore: [ROW, null],
    purge: [STATS],
    count: [1],
    'orphan-clean': [STATS],
    unarchive: [1],
  }

  it('六动作在索引 / 规范序 / 路由表 / 值形状表里同集同序', () => {
    expect(Object.keys(APPLY_ACTION_INDEX)).toEqual([...APPLY_ACTIONS])
    expect([...ROUTE_APPLY_ACTIONS]).toEqual([...APPLY_ACTIONS])
    expect(Object.keys(APPLY_VALUE_SCHEMAS)).toEqual([...APPLY_ACTIONS])
    expect(APPLY_ACTIONS).toHaveLength(6)
  })

  it('慢请求档：聚合写动作或一批多个 id', () => {
    for (const action of APPLY_ACTIONS) {
      const facts = APPLY_ACTION_INDEX[action]
      expect(`${action}:${isSlowApplyRequest(action, 1)}`).toBe(`${action}:${facts.slow}`)
      expect(isSlowApplyRequest(action, 2)).toBe(true)
    }
    expect(REQUEST_TIMEOUT_MS).toBeLessThan(SLOW_REQUEST_TIMEOUT_MS)
  })

  it('判形：每个动作的成功支按样例放行、失败支一律放行', () => {
    for (const action of APPLY_ACTIONS) {
      for (const value of SAMPLES[action]) {
        expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action, ok: true, value }]), `${action} 成功值`).toBe(true)
      }
      expect(
        WIRE_VALUE_GUARDS.apply([
          { id: 'x', action, ok: false, error: { code: SESSION_DELETE_CODES.io, message: '坏了' } },
        ]),
      ).toBe(true)
    }
  })

  it('判形：形状族互斥（null 只属 delete / restore；统计只属 purge / orphan-clean）', () => {
    expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action: 'purge', ok: true, value: null }])).toBe(false)
    expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action: 'count', ok: true, value: STATS }])).toBe(false)
    expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action: 'delete', ok: true, value: 1 }])).toBe(false)
    expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action: 'nope', ok: true, value: 1 }])).toBe(false)
  })
})

describe('段名契约 · 检索请求面', () => {
  const fields = (over: Partial<SearchBodyFields> = {}): SearchBodyFields => ({
    query: '附件',
    cursor: undefined,
    ...over,
  })
  const previewFields = (over: Partial<SearchPreviewBodyFields> = {}): SearchPreviewBodyFields => ({
    query: '附件',
    rowId: 'r1',
    messageIndex: 0,
    ...over,
  })

  it('归一查询串（trim + 小写）并带回游标', () => {
    const cursor = encodeCursor({
      v: 1,
      scope: 'trash',
      queryHash: hashQuery('附件'),
      rowId: 'r1',
      messageIndex: 2,
      total: 1,
    })
    expect(searchBodyOf(fields({ query: '  附件 ', cursor }))).toEqual({ query: '附件', cursor: decodeCursor(cursor) })
  })

  it('缺省可选项是 undefined（不回空串冒充「用户选了」）', () => {
    expect(searchBodyOf(fields())).toEqual({ query: '附件', cursor: undefined })
  })

  it('空白查询串是 400，超长查询串也是 400（不静默截断后搜错东西）', () => {
    expect(() => searchBodyOf(fields({ query: '   ' }))).toThrow(/检索词不能是空白/)
    expect(() => searchBodyOf(fields({ query: '字'.repeat(SEARCH_QUERY_MAX + 1) }))).toThrow(/最多 100 个字符/)
  })

  it('畸形游标是 400', () => {
    expect(() => searchBodyOf(fields({ cursor: '%%%' }))).toThrow(/检索游标不认识/)
  })

  it('预览段解析寻址键与消息下标，空白查询串同样 400', () => {
    expect(searchPreviewBodyOf(previewFields({ query: ' 附件 ', messageIndex: 3 }))).toEqual({
      query: '附件',
      rowId: 'r1',
      messageIndex: 3,
    })
    expect(() => searchPreviewBodyOf(previewFields({ query: '  ' }))).toThrow(/检索词不能是空白/)
  })
})

describe('段名契约 · 信封与判形胶水', () => {
  it('isRemoteResult：合法两臂放行，非信封一律拒', () => {
    expect(isRemoteResult({ ok: true, value: null })).toBe(true)
    expect(isRemoteResult({ ok: false, error: { code: 'c', message: 'm' } })).toBe(true)
    for (const bad of [{}, { ok: true }, { ok: false }, { ok: 'yes', value: 1 }, { ok: false, error: 'm' }, [], null]) {
      expect(isRemoteResult(bad)).toBe(false)
    }
  })

  it('isDSHRemoteError：校验标记位与失败形状（不靠 instanceof，跨 realm / bundle 不成立）', () => {
    expect(isDSHRemoteError({ isDSHRemoteError: true, code: 'c' })).toBe(false)
    expect(isDSHRemoteError({ isDSHRemoteError: true, code: 'c', message: 'm' })).toBe(true)
    expect(isDSHRemoteError({ code: 'c', message: 'm' })).toBe(false)
    expect(isDSHRemoteError({ isDSHRemoteError: true })).toBe(false)
  })

  it('段名表每项恰有 path / method / body 三键，path 以 / 开头', () => {
    for (const [name, segment] of Object.entries(ROUTES)) {
      expect(Object.keys(segment).sort(), name).toEqual(['body', 'method', 'path'])
      expect(segment.path.startsWith('/')).toBe(true)
    }
  })

  it('线上值判形表与 JSON 段逐段对齐（二进制段不进表）', () => {
    const jsonNames = Object.keys(ROUTES).filter((name) => name !== 'attachment')
    expect(Object.keys(WIRE_VALUE_GUARDS).sort()).toEqual(jsonNames.sort())
  })

  it('isWriteProgressWire：idle 与 running 两臂，running 的步骤码与计数越界被拒', () => {
    expect(isWriteProgressWire({ status: 'idle' })).toBe(true)
    const running = { status: 'running', action: 'delete', ids: ['a'], done: 0, total: 1, step: 'moving', startedAt: 1 }
    expect(isWriteProgressWire(running)).toBe(true)
    expect(isWriteProgressWire({ ...running, done: 2 })).toBe(false)
    expect(isWriteProgressWire({ ...running, step: 'resuming' })).toBe(false)
    expect(isWriteProgressWire({ ...running, action: 'count' })).toBe(false)
    expect(isWriteProgressWire({ status: 'pending' })).toBe(false)
  })
})

describe('段名契约 · 声明面补充', () => {
  it('附件三段的声明各就各位：字节段 GET+binary，报告 GET+json，清理 POST+json', () => {
    const attachment = routeOf(ROUTES.attachment.path)
    expect(
      `${attachment?.method}:${attachment?.body}:${String(attachment?.purity)}:${attachment?.read}:${attachment?.response}`,
    ).toBe('GET:none:pure:none:binary')
    const report = routeOf(ROUTES.attachmentOrphans.path)
    expect(`${report?.method}:${report?.body}:${String(report?.purity)}:${report?.read}:${report?.response}`).toBe(
      'GET:none:pure:none:json',
    )
    const clean = routeOf(ROUTES.attachmentClean.path)
    expect(`${clean?.method}:${clean?.body}:${String(clean?.purity)}:${clean?.read}:${clean?.response}`).toBe(
      'POST:none:chained:none:json',
    )
  })

  it('归档 / 补读 / 补暖四段的声明：归档只读、rowTitles pure、projectionWarm 进链', () => {
    const archiveList = routeOf(ROUTES.archiveList.path)
    expect(`${archiveList?.method}:${archiveList?.body}:${String(archiveList?.purity)}:${archiveList?.read}`).toBe(
      'GET:none:pure:none',
    )
    const archiveDetail = routeOf(ROUTES.archiveDetail.path)
    expect(
      `${archiveDetail?.method}:${archiveDetail?.body}:${String(archiveDetail?.purity)}:${archiveDetail?.read}`,
    ).toBe('POST:json:pure:none')
    const rowTitles = routeOf(ROUTES.rowTitles.path)
    expect(`${rowTitles?.method}:${rowTitles?.body}:${String(rowTitles?.purity)}:${rowTitles?.read}`).toBe(
      'POST:json:pure:none',
    )
    const warm = routeOf(ROUTES.projectionWarm.path)
    expect(`${warm?.method}:${warm?.body}:${String(warm?.purity)}:${warm?.read}`).toBe('POST:json:chained:none')
  })

  it('请求体 schema 的键都是 `PARAMS` 的成员（拼错键会让字段闸静默放过）', () => {
    const params: readonly string[] = Object.values(PARAMS)
    for (const [group, schema] of Object.entries(BODY_SCHEMAS)) {
      if (!(schema instanceof z.ZodObject)) continue
      for (const field of Object.keys(schema.shape)) {
        expect(params, `${group}.${field}`).toContain(field)
      }
    }
  })

  it('清册行的线上键集就是 schema 声明的格，必填读数列缺一即判形失败', () => {
    const entry = {
      id: '20261019T120000Z-session-a',
      sessionId: 'session-a',
      projectDir: '--p--',
      workspaceId: 'ws-1',
      wasArchived: false,
      deletedAt: 1_760_000_000_000,
      title: '会话标题',
      sizeBytes: 224 * 1024,
    } satisfies Required<Omit<TrashEntry, 'parentEntryId'>>
    const wire = toWire(entry, { groupBytes: 4096 })
    expect(Object.keys(wire).every((key) => key in TRASH_ROW_VALUE.shape)).toBe(true)
    expect(TRASH_ROW_VALUE.safeParse(wire).success).toBe(true)
    const missing: Record<string, unknown> = { ...wire }
    delete missing.groupBytes
    expect(TRASH_ROW_VALUE.safeParse(missing).success).toBe(false)
    expect(WIRE_VALUE_GUARDS.list([missing])).toBe(false)
  })

  it('必填字段清单与清册接口的必填键集逐格一致（接口加字段而清单没跟 ⇒ 红）', () => {
    expect(Object.keys(REQUIRED_ENTRY_FIELDS).sort()).toEqual(
      ['id', 'sessionId', 'projectDir', 'workspaceId', 'wasArchived', 'deletedAt', 'title', 'sizeBytes'].sort(),
    )
  })
})

describe('段名契约 · 到达序（写动作串行 / 纯读豁免 / 坏 body 先于链）', () => {
  /** 带 deps 的适配器：反例要直接拨 fs 与 host 的替身。 */
  function harnessWith(over: Parameters<typeof createFakeDeps>[0] = {}) {
    const made = createFakeDeps(over)
    const { routes, service } = makeConnectionService()
    const dispose = registerConnectionRoutes(service, createDispatcher(made.deps))
    return { ...made, routes, dispose }
  }

  /** 让第一趟 `/list` 的对账卡住：出现「链被占住」的稳态。 */
  function holdFirstList(fs: ReturnType<typeof createFakeDeps>['fs']): () => void {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let first = true
    fs.listDirs.mockImplementation(async () => {
      if (first) {
        first = false
        await gate
      }
      return []
    })
    return release
  }

  it('前一个请求跑完之前，后一个请求的副作用不发生', async () => {
    const harness = harnessWith()
    const release = holdFirstList(harness.fs)
    const listPromise = call(harness, ROUTES.list.path)
    await vi.waitFor(() => {
      expect(harness.fs.listDirs).toHaveBeenCalled()
    })
    const deletePromise = call(harness, ROUTES.apply.path, {
      method: 'POST',
      body: { [PARAMS.action]: 'delete', [PARAMS.ids]: ['session-abc'] },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // 删除的第一个副作用都还没发生：它被到达序链挡在门外。
    expect(harness.host.isLive).not.toHaveBeenCalled()
    release()
    await listPromise
    await deletePromise
    expect(harness.host.isLive).toHaveBeenCalledWith('session-abc')
    await harness.dispose()
  })

  it('链被对账占住时，/apply 的 count 照样立刻回（纯读豁免跟着动作走）', async () => {
    const harness = harnessWith({ counts: { 'session-parent': 2 } })
    const release = holdFirstList(harness.fs)
    const listPromise = call(harness, ROUTES.list.path)
    await vi.waitFor(() => {
      expect(harness.fs.listDirs).toHaveBeenCalled()
    })
    const count = await call(harness, ROUTES.apply.path, {
      method: 'POST',
      body: { [PARAMS.action]: 'count', [PARAMS.ids]: ['session-parent'] },
    })
    expect(envelopeOf(count)).toEqual({
      ok: true,
      value: [{ id: 'session-parent', action: 'count', ok: true, value: 2 }],
    })
    release()
    await listPromise
    await harness.dispose()
  })

  it('坏 body 在派发边界就 400，不排在到达序链后面', async () => {
    const harness = harnessWith()
    const release = holdFirstList(harness.fs)
    const listPromise = call(harness, ROUTES.list.path)
    await vi.waitFor(() => {
      expect(harness.fs.listDirs).toHaveBeenCalled()
    })
    const bad = await call(harness, ROUTES.apply.path, {
      method: 'POST',
      body: { [PARAMS.action]: 'nope', [PARAMS.ids]: ['session-abc'] },
    })
    expectFailureEnvelope(bad, 400)
    release()
    await listPromise
    await harness.dispose()
  })
})

it('rejects malformed failures in envelopes and batch outcomes', () => {
  const valid = { code: 'c', message: 'm' }
  for (const error of [
    Object.assign([], valid),
    { ...valid, details: [] },
    { ...valid, details: null },
    { ...valid, details: 1 },
  ]) {
    expect(isRemoteResult({ ok: false, error })).toBe(false)
    expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action: 'delete', ok: false, error }])).toBe(false)
  }
  expect(WIRE_VALUE_GUARDS.apply([{ id: 'x', action: 'unknown', ok: false, error: valid }])).toBe(false)
})
