import { rm } from 'node:fs/promises'
import { afterEach, expect, it, vi } from 'vitest'
import {
  registerAgentTools,
  type AgentTool,
  type ApprovalRequest,
  type UserQuestionsService,
} from '../../../src/server/routes/agent-tools.js'
import {
  AGENT_OFF,
  PURGE_MANUAL_REASONS,
  PURGE_MANUAL_RESULT_SCHEMA,
  type AgentPermissions,
} from '../../../src/shared/wire.js'
import { ROUTES } from '../../../src/shared/routes.js'
import { DEFAULT_CONFIG } from '../../../src/server/config.js'
import { pick } from '../../support/fixture.js'
import { createWorld, purgeBody } from './support/api.js'
import { PROJECT_DIR, WORKSPACE_ID, seedSession, seedTrashDir, pathExists } from './support/world.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

type QuestionRequest = Parameters<UserQuestionsService['ask']>[0]

function approvalIntentOf(request: QuestionRequest) {
  const intent = request.questions[0]?.intent
  if (intent?.kind !== 'approval') throw new Error('未收到审批问题')
  return intent
}

async function setup(patch: Partial<AgentPermissions>, withApproval = true, withQuestions = false) {
  const state: { dispose?: ReturnType<typeof registerAgentTools> } = {}
  const w = await createWorld({
    config: { ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, ...patch } },
    host: { workspaceOf: WORKSPACE_ID, projectDirOf: PROJECT_DIR },
    purgeSelectionAvailable: () => state.dispose?.hasPurge() ?? false,
  })
  const tools = new Map<string, AgentTool>()
  const request = vi.fn((_question: ApprovalRequest) => Promise.resolve('allowed-once'))
  const session = {}
  const approval = {
    request,
    config: { policy: 'ask' },
    overrideOf: vi.fn((_session: unknown): string | undefined => undefined),
  }
  const question = vi.fn((request: QuestionRequest): Promise<unknown> => {
    const intent = approvalIntentOf(request)
    return Promise.resolve({
      answers: [{ id: request.questions[0]?.id ?? 'purge', selected: [intent.approve] }],
    })
  })
  const userQuestions: UserQuestionsService = { ask: question }
  const dispose = registerAgentTools(
    {
      register(tool) {
        tools.set(tool.name, tool)
        return () => {
          tools.delete(tool.name)
        }
      },
    },
    () => (withApproval ? approval : undefined),
    w.deps,
    w.dispatch,
    () => (withQuestions ? userQuestions : undefined),
  )
  state.dispose = dispose
  cleanups.push(async () => {
    dispose()
    await w.cleanup()
  })
  const run = (name: string, args: unknown = {}, id = 'session-agent') => {
    const tool = tools.get('dsd_' + name)
    if (!tool) throw new Error('未注册：' + name)
    const agent = { id, session }
    return tool.execute(args, { agent, signal: new AbortController().signal, callId: 'test' })
  }
  const lookup = (selectionCode: string) =>
    w.request(ROUTES.purgeSelection.path, { method: 'POST', body: { selectionCode } })
  const manual = async (selectionCode: string, ids: string[], action = 'purge') => {
    const body = action === 'purge' ? purgeBody(await w.list(), ids) : { action, ids }
    return w.request(ROUTES.apply.path, { method: 'POST', body: { ...body, selectionCode } })
  }
  return { ...w, tools, request, approval, question, session, dispose, run, lookup, manual }
}

function codeOf(result: unknown): string {
  if (!result || typeof result !== 'object' || !('selectionCode' in result) || typeof result.selectionCode !== 'string')
    throw new Error('未收到清单码')
  return result.selectionCode
}

it.each(['ask', 'never', 'unavailable'])('仅生成清单码，宿主为 %s 时均不请求审批、不写入', async (policy) => {
  const w = await setup({ enabled: true, purge: 'manual' }, policy !== 'unavailable')
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.approval.config.policy = policy
  const result = await w.run('purge', { ids: [id] })
  expect(result).toMatchObject({ status: 'manual-required', groupCount: 1, deleted: false, reason: 'manual-policy' })
  expect((await w.lookup(codeOf(result))).body).toMatchObject({ ok: true, value: { entries: [{ id }] } })
  expect(w.request).not.toHaveBeenCalled()
  expect(w.approval.overrideOf).not.toHaveBeenCalled()
  expect(await w.list()).toMatchObject([{ id }])
})

it('仅发码也拒绝调用者及失效目标，不能在参数中夹带确认', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  const ids = [id]
  await expect(w.run('purge', { ids }, 'one')).rejects.toThrow('当前会话')
  await expect(w.run('purge', { ids: [id, 'gone'] })).rejects.toThrow()
  await expect(w.run('purge', { ids, confirm: true })).rejects.toThrow('工具参数')
  expect(w.request).not.toHaveBeenCalled()
  expect(await w.list()).toHaveLength(1)
})

it('confirm 档在会话问题卡确认后执行并返回逐条回执，不请求宿主审批', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  const result = await w.run('purge', { ids: [id] })
  expect(w.question).toHaveBeenCalledTimes(1)
  const request = pick(w.question.mock.calls, 0)[0]
  expect(request.agent).toMatchObject({ id: 'session-agent' })
  expect(request.timeoutMs).toBe(300_000)
  expect(request.questions[0]).toMatchObject({
    id: 'purge',
    options: [{ label: '批准彻底删除' }, { label: '取消' }],
    intent: {
      kind: 'approval',
      approve: '批准彻底删除',
      reject: '取消',
      display: {
        approve: { en: 'Permanently delete', zh: '批准彻底删除' },
      },
    },
  })
  const display = request.questions[0]?.intent?.display
  expect(display?.question.en).toContain('1 trash group')
  expect(display?.question.zh).toContain('1 组')
  expect(display?.detail?.en).toContain(id)
  expect(display?.detail?.zh).toContain(id)
  expect(display?.detail?.zh).toContain('共 1 组 / 1 条会话')
  expect(display?.detail?.zh).toContain('移入时清册合计约')
  expect(request.questions[0]?.detail).toContain(id)
  expect(request.questions[0]?.detail).toBe(display?.detail?.zh)
  expect(request.questions[0]?.options).toHaveLength(2)
  expect(w.request).not.toHaveBeenCalled()
  expect(result).toMatchObject([{ id, action: 'purge', ok: true }])
  expect(await w.list()).toHaveLength(0)
})

it('未归账的回收站条目可被工具列出并在会话确认后彻底删除', async () => {
  const w = await setup({ enabled: true, list: 'allow', purge: 'confirm' }, false, true)
  await seedSession(w.home, { sessionId: 'one' })
  w.host.workspaceOf.mockResolvedValue(undefined)
  await w.apply('delete', ['one'])
  const row = pick(await w.list(), 0)
  expect(row.workspaceId).toBe('')
  await expect(w.run('list')).resolves.toMatchObject({
    items: [{ id: row.id, projectDir: PROJECT_DIR, workspaceId: '' }],
    nextCursor: null,
  })
  await expect(w.run('purge', { ids: [row.id] })).resolves.toMatchObject([{ id: row.id, action: 'purge', ok: true }])
  expect(w.question).toHaveBeenCalledTimes(1)
  expect(await w.list()).toHaveLength(0)
})

it('confirm 档明确拒绝时既不删除也不发码', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, true, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.question.mockImplementationOnce((request: QuestionRequest) =>
    Promise.resolve({
      answers: [{ id: 'purge', selected: [approvalIntentOf(request).reject] }],
    }),
  )
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('拒绝')
  expect(w.request).not.toHaveBeenCalled()
  expect(await w.list()).toMatchObject([{ id }])
})

it('confirm 档问题卡关闭、超时或服务缺席时只发码，查码不执行删除', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, true, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id, deletedAt } = pick(await w.list(), 0)
  w.question.mockRejectedValueOnce(Object.assign(new Error('closed'), { code: 'ASK_CANCELLED' }))
  const closed = await w.run('purge', { ids: [id] })
  expect(closed).toMatchObject({
    status: 'manual-required',
    groupCount: 1,
    deleted: false,
    reason: 'confirm-dismissed',
  })
  expect((await w.lookup(codeOf(closed))).body).toEqual({ ok: true, value: { total: 1, entries: [{ id, deletedAt }] } })
  expect(await w.list()).toMatchObject([{ id }])

  w.question.mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ASK_TIMED_OUT' }))
  const timedOut = await w.run('purge', { ids: [id] })
  expect(timedOut).toMatchObject({ status: 'manual-required', reason: 'confirm-timeout', deleted: false })
  expect((await w.lookup(codeOf(timedOut))).body).toMatchObject({ ok: true, value: { entries: [{ id }] } })

  const absent = await setup({ enabled: true, purge: 'confirm' }, true, false)
  await seedSession(absent.home, { sessionId: 'two' })
  await absent.apply('delete', ['two'])
  const other = pick(await absent.list(), 0)
  const coded = await absent.run('purge', { ids: [other.id] })
  expect(coded).toMatchObject({
    status: 'manual-required',
    groupCount: 1,
    deleted: false,
    reason: 'confirm-unavailable',
  })
  expect(absent.request).not.toHaveBeenCalled()
  expect((await absent.lookup(codeOf(coded))).body).toMatchObject({ ok: true, value: { entries: [{ id: other.id }] } })
})

it('confirm 档目标范围超限时跳过确认卡，短路签发清单码并注明 scope-too-large', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  const ids = ['one', 'two', 'three', 'four', 'five', 'six']
  for (const sessionId of ids) await seedSession(w.home, { sessionId })
  await w.apply('delete', ids)
  const rows = await w.list()
  expect(rows).toHaveLength(6)
  const result = await w.run('purge', { ids: rows.map((row) => row.id) })
  expect(result).toMatchObject({ status: 'manual-required', groupCount: 6, deleted: false, reason: 'scope-too-large' })
  expect(w.question).not.toHaveBeenCalled()
  expect((await w.lookup(codeOf(result))).body).toMatchObject({ ok: true, value: { total: 6 } })
  expect(await w.list()).toHaveLength(6)
})

it('confirm 档成员数超限同样短路签发清单码', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  await seedSession(w.home, { sessionId: 'parent' })
  await w.apply('delete', ['parent'])
  const { id } = pick(await w.list(), 0)
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: {
      parent: Array.from({ length: 15 }, (_, index) => ({
        sessionId: `stranded-${index}`,
        projectDir: PROJECT_DIR,
      })),
    },
  })
  const result = await w.run('purge', { ids: [id] })
  expect(result).toMatchObject({ status: 'manual-required', groupCount: 1, reason: 'scope-too-large', deleted: false })
  expect(w.question).not.toHaveBeenCalled()
  expect((await w.lookup(codeOf(result))).body).toMatchObject({ ok: true, value: { total: 1, entries: [{ id }] } })
  expect(await w.list()).toHaveLength(1)
})

it('confirm 等待确认时撤权，回答批准也不删除不发码', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, true, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.question.mockImplementationOnce((request: QuestionRequest) => {
    Object.assign(w.deps.config.agent ?? {}, { purge: 'deny' })
    w.dispose.sync()
    return Promise.resolve({
      answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }],
    })
  })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow()
  expect(await w.list()).toMatchObject([{ id }])
})

it('confirm 等待回答时不占写队列，回答后才重新核对并写入', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, true, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.question.mockImplementationOnce(async (request: QuestionRequest) => {
    expect(await w.list()).toMatchObject([{ id }])
    return { answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }] }
  })
  await expect(w.run('purge', { ids: [id] })).resolves.toMatchObject([{ id, action: 'purge', ok: true }])
  expect(await w.list()).toHaveLength(0)
})

it('确认中切到仅发码会撤销旧确认，切回会话确认会撤销旧清单并恢复逐次确认', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const ids = [pick(await w.list(), 0).id]
  const change = (purge: 'manual' | 'confirm') => {
    Object.assign(w.deps.config.agent ?? {}, { purge })
    w.dispose.sync()
  }
  w.question.mockImplementationOnce(async (request: QuestionRequest) => {
    change('manual')
    return { answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }] }
  })
  await expect(w.run('purge', { ids })).rejects.toThrow()
  const code = codeOf(await w.run('purge', { ids }))
  expect(w.question).toHaveBeenCalledTimes(1)
  change('confirm')
  expect((await w.lookup(code)).body).toEqual({ ok: true, value: { total: 0, entries: [] } })
  expect((await w.manual(code, ids)).body.ok).toBe(false)
  expect(await w.list()).toHaveLength(1)
  await expect(w.run('purge', { ids })).resolves.toMatchObject([{ ok: true, action: 'purge' }])
  expect(w.question).toHaveBeenCalledTimes(2)
  expect(await w.list()).toHaveLength(0)
})

it('仅发码生成限时临时清单，查码不执行删除，过期后立即失效', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id, deletedAt } = pick(await w.list(), 0)
  const result = await w.run('purge', { ids: [id, id] })
  expect(w.request).not.toHaveBeenCalled()
  expect(result).toMatchObject({
    status: 'manual-required',
    deleted: false,
    groupCount: 1,
    expiresIn: 1800,
    reason: 'manual-policy',
  })
  const code = codeOf(result)
  expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
  expect(JSON.stringify(result)).not.toContain(PROJECT_DIR)
  const found = await w.lookup(code.replace('-', '').toLowerCase())
  expect(found.body).toEqual({ ok: true, value: { total: 1, entries: [{ id, deletedAt }] } })
  await expect(w.run('purge', { ids: [id], selectionCode: code })).rejects.toThrow()
  expect((await w.manual(code, [])).status).toBe(400)
  w.clock.advance(30 * 60 * 1000)
  expect((await w.lookup(code)).body).toEqual({ ok: true, value: { total: 0, entries: [] } })
  expect((await w.manual(code, [id])).body.ok).toBe(false)
  expect(await w.list()).toMatchObject([{ id }])
})

it('只保留当前实例最近 20 份清单，淘汰的码和跨实例的码均不可用', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const ids = [pick(await w.list(), 0).id]
  const issue = async () => codeOf(await w.run('purge', { ids }))
  const first = await issue()
  const second = await issue()
  for (let i = 0; i < 19; i++) await issue()
  const empty = { ok: true, value: { total: 0, entries: [] } }
  expect((await w.lookup(first)).body).toEqual(empty)
  expect((await w.lookup(second)).body).toMatchObject({ ok: true, value: { total: 1 } })
  const other = await setup({ enabled: true, purge: 'manual' })
  expect((await other.lookup(second)).body).toEqual(empty)
  expect((await w.manual(second, ids, 'delete')).status).toBe(400)
  expect(await w.list()).toHaveLength(1)
})

it('恢复后同一毫秒再次移入，旧清单跳过重用的条目；其余条目仍可单独确认', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  for (const sessionId of ['one', 'two']) await seedSession(w.home, { sessionId })
  await w.apply('delete', ['one', 'two'])
  const rows = await w.list()
  const first = pick(rows, 0)
  const second = pick(rows, 1)
  const ids = [first.id, second.id]
  const code = codeOf(await w.run('purge', { ids }))
  await w.apply('restore', [first.id])
  await w.apply('delete', [first.sessionId])
  expect((await w.lookup(code)).body).toMatchObject({ ok: true, value: { total: 2, entries: [{ id: second.id }] } })
  expect((await w.manual(code, ids)).body.ok).toBe(false)
  expect(await w.list()).toHaveLength(2)
  expect((await w.manual(code, [second.id])).body).toMatchObject({ ok: true, value: [{ ok: true, id: second.id }] })
  expect(await w.list()).toMatchObject([{ id: first.id }])
})

it('发码、查码、确认分别核对整组：隐藏子条目不能升格，新增盘上后代后禁止沿旧范围写入', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  for (const sessionId of ['parent', 'child', 'extra']) await seedSession(w.home, { sessionId })
  const child = { sessionId: 'child', projectDir: PROJECT_DIR }
  const extra = { sessionId: 'extra', projectDir: PROJECT_DIR }
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { parent: [child], child: [] } })
  await w.apply('delete', ['parent'])
  const { id } = pick(await w.list(), 0)
  const hidden = pick(
    (await w.manifest.list()).filter((row) => row.id !== id),
    0,
  )
  await expect(w.run('purge', { ids: [hidden.id] })).rejects.toThrow()
  await expect(w.run('purge', { ids: [id, 'missing'] })).rejects.toThrow()
  const code = codeOf(await w.run('purge', { ids: [id] }))
  expect((await w.lookup(code)).body).toMatchObject({ ok: true, value: { entries: [{ id }] } })
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { parent: [child], child: [extra] } })
  expect((await w.manual(code, [id])).body.ok).toBe(false)
  expect((await w.lookup(code)).body).toEqual({ ok: true, value: { total: 1, entries: [] } })
  expect(await w.manifest.list()).toHaveLength(2)
})

it('清单跟随可见分组，父条目已丢失的子会话能单独导入并手动恢复', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'child' })
  await w.apply('delete', ['child'])
  const child = pick(await w.manifest.list(), 0)
  await w.manifest.add({ ...child, parentEntryId: 'gone' })
  const ids = [child.id]
  const code = codeOf(await w.run('purge', { ids }))
  expect((await w.lookup(code)).body).toMatchObject({ ok: true, value: { entries: [{ id: child.id }] } })
  expect((await w.manual(code, ids, 'restore')).body).toMatchObject({ ok: true, value: [{ ok: true }] })
  expect(await w.list()).toHaveLength(0)
})

it('发码后调用者换工作区，查码与提交仍按原清单进行', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const ids = [pick(await w.list(), 0).id]
  const code = codeOf(await w.run('purge', { ids }))
  w.host.workspaceOf.mockResolvedValue('another')
  expect((await w.lookup(code)).body).toMatchObject({ ok: true, value: { total: 1, entries: [{ id: ids[0] }] } })
  expect((await w.manual(code, ids)).body).toMatchObject({ ok: true, value: [{ ok: true }] })
  expect(await w.list()).toHaveLength(0)
})

it('清单可跨工作区发码，用户手选其它工作区的条目也在同一次确认中处理', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  for (const sessionId of ['one', 'foreign']) await seedSession(w.home, { sessionId })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  await w.apply('delete', ['one', 'foreign'])
  const rows = await w.list()
  const ids = rows.map((row) => row.id)
  const code = codeOf(await w.run('purge', { ids }))
  expect((await w.lookup(code)).body).toMatchObject({ ok: true, value: { total: 2, entries: [{}, {}] } })
  expect((await w.manual(code, ids)).body).toMatchObject({ ok: true, value: [{ ok: true }, { ok: true }] })
  expect(await w.list()).toHaveLength(0)
})

it('查码预览跳过新增子会话或含调用者的组，不连累其余未变组', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  for (const sessionId of ['keep', 'tainted', 'foreign-kid']) await seedSession(w.home, { sessionId })
  await w.apply('delete', ['keep', 'tainted'])
  const rows = await w.list()
  const keep = pick(
    rows.filter((row) => row.sessionId === 'keep'),
    0,
  )
  const tainted = pick(
    rows.filter((row) => row.sessionId === 'tainted'),
    0,
  )
  const code = codeOf(await w.run('purge', { ids: [keep.id, tainted.id] }))
  w.host.subagentMembersOf.mockImplementation(async (parents) => ({
    available: true,
    value: Object.fromEntries(
      parents.map((id) => [id, id === 'tainted' ? [{ sessionId: 'foreign-kid', projectDir: PROJECT_DIR }] : []]),
    ),
  }))
  expect((await w.lookup(code)).body).toEqual({
    ok: true,
    value: { total: 2, entries: [{ id: keep.id, deletedAt: keep.deletedAt }] },
  })
  expect((await w.manual(code, [keep.id, tainted.id])).body).toMatchObject({
    ok: false,
    error: { details: { text: { code: 'selection-changed' } } },
  })
  expect((await w.manual(code, [keep.id])).body).toMatchObject({ ok: true, value: [{ ok: true, id: keep.id }] })
})

it('关闭再开启彻底删除权限，之前发出的清单码不恢复，其他工具没有人工接手分支', async () => {
  const w = await setup({ enabled: true, purge: 'manual', restore: 'ask', list: 'ask' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const ids = [pick(await w.list(), 0).id]
  w.approval.config.policy = 'never'
  w.request.mockResolvedValue('rejected')
  const code = codeOf(await w.run('purge', { ids }))
  await expect(w.run('restore', { ids })).rejects.toThrow(/never/)
  await expect(w.run('list')).rejects.toThrow(/never/)
  for (const purge of ['deny', 'manual']) {
    Object.assign(w.deps.config.agent ?? {}, { purge })
    w.dispose.sync()
  }
  expect((await w.lookup(code)).body).toEqual({ ok: true, value: { total: 0, entries: [] } })
  expect((await w.manual(code, ids)).body.ok).toBe(false)
  expect(await w.list()).toHaveLength(1)
})

it('宿主审批区分会话策略、审批拒绝、取消、无通道与非单次批准，未获准均不写入', async () => {
  const w = await setup({ enabled: true, restore: 'ask' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  const restore = () => w.run('restore', { ids: [id] })
  w.request.mockResolvedValue('rejected')
  w.approval.overrideOf.mockReturnValueOnce('never')
  await expect(restore()).rejects.toThrow(/never/)
  expect(w.approval.overrideOf).toHaveBeenCalledWith(w.session)
  w.approval.overrideOf.mockReturnValueOnce('ask')
  const rejected = restore()
  await expect(rejected).rejects.toThrow('拒绝')
  await expect(rejected).rejects.not.toThrow('never')
  w.approval.overrideOf.mockImplementationOnce(() => {
    throw new Error('private path')
  })
  await expect(restore()).rejects.toThrow(/未获得.*批准.*ask/)
  w.request.mockResolvedValueOnce('cancelled')
  await expect(restore()).rejects.toThrow('取消')
  w.request.mockResolvedValueOnce('unavailable')
  await expect(restore()).rejects.toThrow('审批通道')
  w.request.mockResolvedValueOnce('allowed-always')
  await expect(restore()).rejects.toThrow('未获得')
  expect(w.request).toHaveBeenCalledTimes(6)
  expect(await w.list()).toMatchObject([{ id }])
})

it('宿主没有审批服务时直接拒绝需要批准的操作，不请求也不写入', async () => {
  const w = await setup({ enabled: true, list: 'ask', trash: 'ask' }, false)
  const dir = await seedSession(w.home, { sessionId: 'one' })
  await expect(w.run('list')).rejects.toThrow('宿主没有审批服务')
  await expect(w.run('move', { ids: ['one'] })).rejects.toThrow('宿主没有审批服务')
  expect(w.request).not.toHaveBeenCalled()
  expect(await pathExists(dir)).toBe(true)
})

it('宿主不暴露会话策略时仍按拒绝处理并给出通用审批提示', async () => {
  const w = await setup({ enabled: true, restore: 'ask' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.request.mockResolvedValueOnce('rejected')
  delete (w.approval as { overrideOf?: unknown }).overrideOf
  await expect(w.run('restore', { ids: [id] })).rejects.toThrow(/未获得.*批准.*ask/)
  expect(await w.list()).toMatchObject([{ id }])
})

it('全部授权时只公开五个插件专属名称，审批也使用已注册名称', async () => {
  const w = await setup({ enabled: true, list: 'ask', preview: 'ask', trash: 'ask', restore: 'ask', purge: 'confirm' })
  expect(new Set(w.tools.keys())).toEqual(new Set(['dsd_list', 'dsd_preview', 'dsd_move', 'dsd_restore', 'dsd_purge']))
  await w.run('list')
  expect(pick(w.request.mock.calls, 0)[0].toolName).toBe('dsd_list')
})

it('关闭时不注册，开启时仅注册授权项，卸载后旧引用不能使用', async () => {
  const off = await setup({ list: 'allow' })
  expect(off.tools.size).toBe(0)
  const w = await setup({ enabled: true, list: 'ask' })
  expect([...w.tools.keys()]).toEqual(['dsd_list'])
  const tool = pick([...w.tools.values()], 0)
  w.request.mockResolvedValueOnce('rejected')
  await expect(w.run('list')).rejects.toThrow()
  await expect(w.run('list')).resolves.toEqual({ items: [], nextCursor: null })
  expect(w.request).toHaveBeenCalledTimes(2)
  w.dispose()
  expect(w.tools.size).toBe(0)
  await expect(
    tool.execute({}, { agent: { id: 'session-agent' }, callId: 'late', signal: new AbortController().signal }),
  ).rejects.toThrow()
})

it('批量预览逐项报告缺失会话，残留的子会话不能冒充已不存在的父会话', async () => {
  const w = await setup({ enabled: true, preview: 'ask' })
  w.host.projectDirOf.mockImplementation((id) => Promise.resolve(id === 'found' ? PROJECT_DIR : undefined))
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { found: [], missing: [], gone: [{ sessionId: 'stranded', projectDir: PROJECT_DIR }] },
  })
  const error = { code: 'sessiondelete/not-found', reason: 'session-missing' }
  await expect(w.run('preview', { ids: ['missing', 'found', 'gone'] })).resolves.toMatchObject([
    { id: 'missing', ok: false, error },
    { id: 'found', ok: true, members: [{ sessionId: 'found' }] },
    { id: 'gone', ok: false, error },
  ])
  expect(pick(w.request.mock.calls, 0)[0].displayReason.zh).not.toContain('stranded')
})

it('预览把已在回收站的会话报为 session-in-trash，其余缺失仍是 session-missing', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  await seedSession(w.home, { sessionId: 'trashed' })
  await w.apply('delete', ['trashed'])
  w.host.projectDirOf.mockResolvedValue(undefined)
  await expect(w.run('preview', { ids: ['trashed', 'gone'] })).resolves.toMatchObject([
    { id: 'trashed', ok: false, error: { code: 'sessiondelete/not-found', reason: 'session-in-trash' } },
    { id: 'gone', ok: false, error: { code: 'sessiondelete/not-found', reason: 'session-missing' } },
  ])
})

it('预览的回收站判据按 bareSessionId 归一（两代宿主写法）', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  await seedSession(w.home, { sessionId: 'session-trashed' })
  await w.apply('delete', ['session-trashed'])
  await seedSession(w.home, { sessionId: 'plain-trashed' })
  await w.apply('delete', ['plain-trashed'])
  w.host.projectDirOf.mockResolvedValue(undefined)
  await expect(w.run('preview', { ids: ['trashed', 'session-plain-trashed'] })).resolves.toMatchObject([
    { id: 'trashed', ok: false, error: { code: 'sessiondelete/not-found', reason: 'session-in-trash' } },
    { id: 'session-plain-trashed', ok: false, error: { code: 'sessiondelete/not-found', reason: 'session-in-trash' } },
  ])
})

it('预览把只在回收站目录、尚未入清册的会话也报为 session-in-trash', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  await seedTrashDir(w.home, { sessionId: 'dir-only' }, w.clock.value)
  w.host.projectDirOf.mockResolvedValue(undefined)
  await expect(w.run('preview', { ids: ['dir-only'] })).resolves.toMatchObject([
    { id: 'dir-only', ok: false, error: { code: 'sessiondelete/not-found', reason: 'session-in-trash' } },
  ])
})

it('清册读不出时预览响亮失败，不把读错误折成 session-missing', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  w.host.projectDirOf.mockResolvedValue(undefined)
  const raw = vi.spyOn(w.deps.ledger, 'raw').mockRejectedValue(new Error('EACCES: ledger'))
  await expect(w.run('preview', { ids: ['gone'] })).rejects.toThrow(/工具调用未完成/)
  expect(raw).toHaveBeenCalled()
})

it('预览与移入共用子会话闭包，不能借父会话删除自己', async () => {
  const w = await setup({ enabled: true, preview: 'allow', trash: 'allow' })
  const dir = await seedSession(w.home, { sessionId: 'parent' })
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { parent: [{ sessionId: 'agent', projectDir: PROJECT_DIR }] },
  })
  await expect(w.run('preview', { ids: ['parent'] })).resolves.toMatchObject([
    { id: 'parent', members: [{ sessionId: 'parent' }, { sessionId: 'agent' }] },
  ])
  await expect(w.run('move', { ids: ['parent'] })).rejects.toThrow('当前会话')
  await expect(w.run('move', { ids: ['agent'] })).rejects.toThrow('当前会话')
  w.host.subagentMembersOf.mockResolvedValue({ available: false })
  await expect(w.run('move', { ids: ['parent'] })).rejects.toThrow()
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { parent: [] } })
  expect(await pathExists(dir)).toBe(true)
  expect(w.request).not.toHaveBeenCalled()
})

it('移入不再按调用者工作区过滤目标会话', async () => {
  const w = await setup({ enabled: true, trash: 'allow' })
  const dir = await seedSession(w.home, { sessionId: 'foreign' })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  await expect(w.run('move', { ids: ['foreign'] })).resolves.toMatchObject([
    { ok: true, value: { sessionId: 'foreign' } },
  ])
  expect(await pathExists(dir)).toBe(false)
})

it('热开关按已授予权限注册，撤销后旧引用不可执行', async () => {
  const w = await setup({})
  const policy = w.deps.config.agent ?? {}
  Object.assign(policy, { enabled: true, list: 'allow' })
  w.dispose.sync()
  const tool = pick([...w.tools.values()], 0)
  expect(tool.name).toBe('dsd_list')
  Object.assign(policy, { enabled: false })
  w.dispose.sync()
  expect(w.tools.size).toBe(0)
  Object.assign(policy, { enabled: true })
  w.dispose.sync()
  await expect(
    tool.execute({}, { agent: { id: 'session-agent' }, callId: 'old', signal: new AbortController().signal }),
  ).rejects.toThrow()
  await expect(w.run('list')).resolves.toMatchObject({ items: [] })
})

it('预览不按工作区限制，通过整组范围询问后返回标题', async () => {
  const w = await setup({ enabled: true, preview: 'ask' })
  await seedSession(w.home, { sessionId: 'foreign' })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { foreign: [] } })
  await expect(w.run('preview', { ids: ['foreign'] })).resolves.toMatchObject([
    { id: 'foreign', ok: true, members: [{ sessionId: 'foreign' }] },
  ])
  w.request.mockClear()
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { parent: [{ sessionId: 'child', projectDir: PROJECT_DIR }] },
  })
  w.host.titleOf.mockImplementation((id) => Promise.resolve(id === 'parent' ? '父标题' : '子标题'))
  await expect(w.run('preview', { ids: ['parent'] })).resolves.toMatchObject([
    {
      id: 'parent',
      members: [
        { sessionId: 'parent', title: '父标题' },
        { sessionId: 'child', title: '子标题' },
      ],
    },
  ])
  const question = pick(w.request.mock.calls, 0)[0]
  expect(question.displayReason.zh).toContain('父标题')
  expect(question.reason).not.toContain('父标题')
})

it('预览审批等待时组成员变化，不返回旧范围或未获准的新标题', async () => {
  const w = await setup({ enabled: true, preview: 'ask' })
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { parent: [] } })
  w.request.mockImplementationOnce(async () => {
    w.host.subagentMembersOf.mockResolvedValue({
      available: true,
      value: { parent: [{ sessionId: 'child', projectDir: PROJECT_DIR }] },
    })
    return 'allowed-once'
  })
  await expect(w.run('preview', { ids: ['parent'] })).rejects.toThrow('变化')
  expect(w.request).toHaveBeenCalledTimes(1)
})

it('预览回执附轻量辨识元数据：优先缓存投影单趟读，缺席字段省略且不伪造', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { a: [], b: [] } })
  w.host.titleOf.mockImplementation(async (id) => `标题-${id}`)
  w.host.projectDirOf.mockResolvedValue(PROJECT_DIR)
  w.host.workspaceOf.mockImplementation(async (id) => (id === 'a' ? WORKSPACE_ID : undefined))
  w.host.cachedSessionRows.mockResolvedValue({
    status: 'ready',
    rows: [
      {
        sessionId: 'a',
        projectDir: PROJECT_DIR,
        subagent: false,
        title: 'A',
        createdAt: 10,
        lastPromptAt: 20,
        sizeBytes: 300,
        isSeeded: true,
        parentSessionId: 'origin',
      },
      { sessionId: 'b', projectDir: PROJECT_DIR, subagent: false, title: 'B', isSeeded: false },
    ],
  })
  const result = await w.run('preview', { ids: ['a', 'b'] })
  expect(result).toStrictEqual([
    {
      id: 'a',
      ok: true,
      members: [{ sessionId: 'a', title: '标题-a' }],
      projectDir: PROJECT_DIR,
      workspaceId: WORKSPACE_ID,
      createdAt: 10,
      lastPromptAt: 20,
      sizeBytes: 300,
      isSeeded: true,
      parentSessionId: 'origin',
    },
    {
      id: 'b',
      ok: true,
      members: [{ sessionId: 'b', title: '标题-b' }],
      projectDir: PROJECT_DIR,
      isSeeded: false,
    },
  ])
  expect(w.host.cachedSessionRows).toHaveBeenCalledWith(['a', 'b'], { sizeFailure: 'absent' })
})

it('旧宿主没有投影缓存时预览回退身份表 / 提问时间 / 大小读数，updatedAt 等于创建时间不冒充提问时间', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { a: [], b: [] } })
  w.host.titleOf.mockImplementation(async (id) => `标题-${id}`)
  w.host.projectDirOf.mockResolvedValue(PROJECT_DIR)
  w.host.workspaceOf.mockResolvedValue(undefined)
  w.host.listSessions.mockResolvedValue({
    available: true,
    value: [
      {
        sessionId: 'a',
        projectDir: PROJECT_DIR,
        subagent: false,
        createdAt: 11,
        isSeeded: true,
        parentSessionId: 'source',
      },
      { sessionId: 'b', projectDir: PROJECT_DIR, subagent: false, createdAt: 5 },
    ],
  })
  w.host.sessionActivity.mockResolvedValue({
    available: true,
    value: new Map([
      ['a', 22],
      ['b', 5],
    ]),
  })
  w.host.persistedSizes.mockResolvedValue({
    available: true,
    value: new Map<string, number | undefined>([
      ['a', 512],
      ['b', undefined],
    ]),
  })
  const result = await w.run('preview', { ids: ['a', 'b'] })
  expect(result).toStrictEqual([
    {
      id: 'a',
      ok: true,
      members: [{ sessionId: 'a', title: '标题-a' }],
      projectDir: PROJECT_DIR,
      createdAt: 11,
      lastPromptAt: 22,
      sizeBytes: 512,
      isSeeded: true,
      parentSessionId: 'source',
    },
    {
      id: 'b',
      ok: true,
      members: [{ sessionId: 'b', title: '标题-b' }],
      projectDir: PROJECT_DIR,
      createdAt: 5,
    },
  ])
})

it('预览元数据补读途中撤权：补读完再核权限，不向模型交付标题与元数据', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { a: [] } })
  w.host.titleOf.mockResolvedValue('会话A')
  w.host.projectDirOf.mockResolvedValue(PROJECT_DIR)
  w.host.workspaceOf.mockResolvedValue(undefined)
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  w.host.cachedSessionRows.mockImplementation(async () => {
    await gate
    return {
      status: 'ready' as const,
      rows: [{ sessionId: 'a', projectDir: PROJECT_DIR, subagent: false, title: 'A', isSeeded: false }],
    }
  })

  const pending = w.run('preview', { ids: ['a'] })
  await vi.waitFor(() => expect(w.host.cachedSessionRows).toHaveBeenCalledTimes(1))
  Object.assign(w.deps.config.agent ?? {}, { preview: 'deny' })
  release()
  await expect(pending).rejects.toThrow('工具权限已变化')
})

it('预览返回归档/运行状态与独立分支（不混入依赖成员），ask 审批同时覆盖独立分支并复核变化', async () => {
  const w = await setup({ enabled: true, preview: 'ask' })
  w.host.projectDirOf.mockResolvedValue(PROJECT_DIR)
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { main: [{ sessionId: 'sub-1', projectDir: PROJECT_DIR }] },
  })
  w.host.independentBranchesOf.mockResolvedValue({
    available: true,
    value: {
      main: [
        { sessionId: 'fork-1', parentSessionId: 'main', projectDir: PROJECT_DIR },
        { sessionId: 'rewind-1', parentSessionId: 'main', projectDir: PROJECT_DIR, origin: 'rewind' },
      ],
    },
  })
  w.host.isArchived.mockImplementation(async (id) => id === 'main')
  w.host.isLive.mockImplementation(async (id) => id === 'sub-1')
  w.host.titleOf.mockImplementation(async (id) => `标题-${id}`)
  w.host.cachedSessionRows.mockImplementation(async (ids) => {
    if (ids?.includes('fork-1')) {
      return {
        status: 'ready',
        rows: [
          {
            sessionId: 'fork-1',
            projectDir: PROJECT_DIR,
            subagent: false,
            title: '分支一',
            createdAt: 100,
            lastPromptAt: 200,
            sizeBytes: 400,
          },
          { sessionId: 'rewind-1', projectDir: PROJECT_DIR, subagent: false, title: '回溯一', createdAt: 150 },
        ],
      }
    }
    return {
      status: 'ready',
      rows: [{ sessionId: 'main', projectDir: PROJECT_DIR, subagent: false, title: '主会话', createdAt: 10 }],
    }
  })

  const result = await w.run('preview', { ids: ['main'] })
  expect(result).toStrictEqual([
    {
      id: 'main',
      ok: true,
      members: [
        { sessionId: 'main', title: '标题-main' },
        { sessionId: 'sub-1', title: '标题-sub-1' },
      ],
      projectDir: PROJECT_DIR,
      workspaceId: WORKSPACE_ID,
      createdAt: 10,
      archived: true,
      live: true,
      independentBranches: [
        {
          sessionId: 'fork-1',
          parentSessionId: 'main',
          title: '分支一',
          createdAt: 100,
          lastPromptAt: 200,
          sizeBytes: 400,
        },
        {
          sessionId: 'rewind-1',
          parentSessionId: 'main',
          title: '回溯一',
          origin: 'rewind',
          createdAt: 150,
        },
      ],
    },
  ])
  const askCall = pick(w.request.mock.calls, 0)[0]
  expect(askCall.displayReason.zh).toContain('分支一')
  expect(askCall.reason).toContain('fork-1')
  expect(askCall.reason).not.toContain('分支一')

  // 审批期间独立分支变化时拒绝交付，不泄漏未获准的新分支标题
  w.request.mockImplementationOnce(async () => {
    w.host.independentBranchesOf.mockResolvedValue({
      available: true,
      value: {
        main: [
          { sessionId: 'fork-1', parentSessionId: 'main', projectDir: PROJECT_DIR },
          { sessionId: 'fork-new', parentSessionId: 'main', projectDir: PROJECT_DIR },
        ],
      },
    })
    return 'allowed-once'
  })
  await expect(w.run('preview', { ids: ['main'] })).rejects.toThrow('变化')
})

it('语料缺席或回退缺行时预览仍保留独立分支标题与持久化大小读数', async () => {
  const w = await setup({ enabled: true, preview: 'allow' })
  w.host.projectDirOf.mockResolvedValue(PROJECT_DIR)
  w.host.workspaceOf.mockResolvedValue(undefined)
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { main: [] } })
  w.host.independentBranchesOf.mockResolvedValue({
    available: true,
    value: { main: [{ sessionId: 'fork-1', parentSessionId: 'main', projectDir: PROJECT_DIR }] },
  })
  w.host.titleOf.mockImplementation(async (id) => `标题-${id}`)
  w.host.cachedSessionRows.mockResolvedValue({ status: 'corpus-missing' })
  w.host.persistedSizes.mockResolvedValue({ available: true, value: new Map([['main', 777]]) })

  const corpusMissing = await w.run('preview', { ids: ['main'] })
  expect(corpusMissing).toStrictEqual([
    {
      id: 'main',
      ok: true,
      members: [{ sessionId: 'main', title: '标题-main' }],
      projectDir: PROJECT_DIR,
      sizeBytes: 777,
      independentBranches: [{ sessionId: 'fork-1', parentSessionId: 'main', title: '标题-fork-1' }],
    },
  ])

  // cache-missing 且 listSessions 漏掉目标时，仍保留 persistedSizes 里的 sizeBytes
  w.host.cachedSessionRows.mockResolvedValue({ status: 'cache-missing' })
  w.host.listSessions.mockResolvedValue({ available: true, value: [] })
  const missingInCorpus = await w.run('preview', { ids: ['main'] })
  expect(missingInCorpus).toStrictEqual([
    {
      id: 'main',
      ok: true,
      members: [{ sessionId: 'main', title: '标题-main' }],
      projectDir: PROJECT_DIR,
      sizeBytes: 777,
      independentBranches: [{ sessionId: 'fork-1', parentSessionId: 'main', title: '标题-fork-1' }],
    },
  ])

  // cache-missing 且语料里有分支行、标题快照漏了它：仍按 titleOf 出标题，不把身份行的 createdAt 带进分支读数
  w.host.listSessions.mockResolvedValue({
    available: true,
    value: [{ sessionId: 'fork-1', projectDir: PROJECT_DIR, subagent: false, createdAt: 123 }],
  })
  w.host.titleSnapshots.mockResolvedValue({ available: true, value: new Map([['other', '别的标题']]) })
  const branchWithoutSnapshot = await w.run('preview', { ids: ['main'] })
  expect(branchWithoutSnapshot).toStrictEqual([
    {
      id: 'main',
      ok: true,
      members: [{ sessionId: 'main', title: '标题-main' }],
      projectDir: PROJECT_DIR,
      sizeBytes: 777,
      independentBranches: [{ sessionId: 'fork-1', parentSessionId: 'main', title: '标题-fork-1' }],
    },
  ])
})

it('manual 档工具输出 JSON Schema 与实发回执（含 reason 枚举）一致', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const result = await w.run('purge', { ids: [pick(await w.list(), 0).id] })
  expect(PURGE_MANUAL_RESULT_SCHEMA.safeParse(result).success).toBe(true)
  if (result === null || typeof result !== 'object') throw new Error('回执应为对象')

  const schema = w.tools.get('dsd_purge')?.output.schema ?? {}
  const props = schema.properties !== null && typeof schema.properties === 'object' ? schema.properties : {}
  expect(schema).toMatchObject({ properties: { reason: { enum: [...PURGE_MANUAL_REASONS] } } })
  for (const key of Object.keys(result)) expect(Object.keys(props)).toContain(key)
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : []
  expect(required).toEqual(['status', 'selectionCode', 'groupCount', 'expiresIn', 'deleted'])
  for (const key of required) expect(Object.hasOwn(result, key)).toBe(true)
})

it('审批过程中撤权，已经发出的批准不能移入会话', async () => {
  const w = await setup({ enabled: true, trash: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'parent' })
  w.request.mockImplementationOnce(async () => {
    Object.assign(w.deps.config.agent ?? {}, { trash: 'deny' })
    return 'allowed-once'
  })
  await expect(w.run('move', { ids: ['parent'] })).rejects.toThrow()
  expect(await pathExists(dir)).toBe(true)
})

it('审批等待不占写队列，成员变化后旧批准不能写入', async () => {
  const w = await setup({ enabled: true, trash: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'parent' })
  w.request.mockImplementationOnce(async () => {
    await w.list()
    w.host.subagentMembersOf.mockResolvedValue({
      available: true,
      value: { parent: [{ sessionId: 'new', projectDir: PROJECT_DIR }] },
    })
    return 'allowed-once'
  })
  await expect(w.run('move', { ids: ['parent'] })).rejects.toThrow('变化')
  expect(await pathExists(dir)).toBe(true)
})

it('审批期间只有标题变化也拒绝旧批准，重新核对后可再次移入', async () => {
  const w = await setup({ enabled: true, trash: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'parent' })
  w.host.titleOf.mockResolvedValue('审批时标题')
  w.request.mockImplementationOnce(async () => {
    w.host.titleOf.mockResolvedValue('更新后的标题')
    return 'allowed-once'
  })
  await expect(w.run('move', { ids: ['parent'] })).rejects.toThrow('变化')
  expect(await pathExists(dir)).toBe(true)
  await expect(w.run('move', { ids: ['parent'] })).resolves.toMatchObject([{ ok: true }])
  expect(pick(w.request.mock.calls, 1)[0].displayReason.zh).toContain('更新后的标题')
  expect(await pathExists(dir)).toBe(false)
})

it('真实目录：批量移入逐条回执，清单包含全部工作区，用条目 id 恢复及按次彻底删除', async () => {
  const w = await setup(
    { enabled: true, list: 'allow', trash: 'allow', restore: 'allow', purge: 'confirm' },
    true,
    true,
  )
  const dir = await seedSession(w.home, { sessionId: 'one' })
  await seedSession(w.home, { sessionId: 'two' })
  await seedSession(w.home, { sessionId: 'foreign' })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  await w.apply('delete', ['foreign'])
  const outcomes = await w.run('move', { ids: ['one', 'two', 'missing'] })
  expect(JSON.stringify(outcomes)).not.toContain(PROJECT_DIR)
  expect(outcomes).toMatchObject([
    { ok: true, value: { sessionId: 'one' } },
    { ok: true, value: { sessionId: 'two' } },
    { ok: false, error: { code: 'sessiondelete/not-found', reason: 'session-dir-missing' } },
  ])
  expect(await pathExists(dir)).toBe(false)
  const rows = await w.list()
  const one = pick(
    rows.filter((row) => row.sessionId === 'one'),
    0,
  )
  const two = pick(
    rows.filter((row) => row.sessionId === 'two'),
    0,
  )
  await expect(w.run('list')).resolves.toMatchObject({ items: [{}, {}, {}], nextCursor: null })
  await expect(w.run('restore', { ids: [one.id] })).resolves.toMatchObject([{ ok: true }])
  expect(await pathExists(dir)).toBe(true)
  expect(w.request).not.toHaveBeenCalled()
  w.question.mockResolvedValueOnce({ answers: [{ id: 'purge', selected: ['取消'] }] })
  await expect(w.run('purge', { ids: [two.id] })).rejects.toThrow('拒绝')
  expect(await w.list()).toHaveLength(2)
  await expect(w.run('purge', { ids: [two.id] })).resolves.toMatchObject([{ ok: true, value: { removed: 1 } }])
  expect(pick(w.question.mock.calls, 1)[0].questions[0]?.detail).toContain(two.id)
  expect(await w.list()).toMatchObject([{ sessionId: 'foreign' }])
})

it('工具异常只透露官方形状的码或已知系统码，不回传路径或异常原文', async () => {
  const w = await setup({ enabled: true, list: 'allow' })
  const path = 'C:/private/sessions'
  for (const [code, expected] of [
    ['EACCES', 'EACCES'],
    ['sessiondelete/project-missing', 'sessiondelete/project-missing'],
    ['workspace/session-active', 'workspace/session-active'],
    ['gateway/internal', 'gateway/internal'],
    ['sessiondelete/' + path, 'sessiondelete/io'],
    ['sessiondelete/IO', 'sessiondelete/io'],
  ] as const) {
    w.host.projectOrder.mockRejectedValueOnce(Object.assign(new Error('secret ' + path), { code }))
    const result = w.run('list')
    await expect(result).rejects.toThrow(expected)
    await expect(result).rejects.not.toThrow(/private|secret/)
  }
})

it('移入失败的逐条回执保留官方码，过滤路径并保留可信原因', async () => {
  const w = await setup({ enabled: true, trash: 'allow' })
  const dir = await seedSession(w.home, { sessionId: 'one' })
  const failure = { isDSHRemoteError: true, code: 'sessiondelete/C:/private/sessions', message: 'secret' }
  w.host.isLive.mockRejectedValueOnce(failure)
  await expect(w.run('move', { ids: ['one'] })).resolves.toEqual([
    { id: 'one', action: 'delete', ok: false, error: { code: 'sessiondelete/io', reason: 'sessiondelete/io' } },
  ])
  w.host.isLive.mockRejectedValueOnce({
    ...failure,
    details: { text: { code: 'service-missing', params: { service: 'secret' } } },
  })
  await expect(w.run('move', { ids: ['one'] })).resolves.toEqual([
    { id: 'one', action: 'delete', ok: false, error: { code: 'sessiondelete/io', reason: 'service-missing' } },
  ])
  w.host.isLive.mockRejectedValueOnce({ ...failure, code: 'workspace/session-active' })
  await expect(w.run('move', { ids: ['one'] })).resolves.toEqual([
    {
      id: 'one',
      action: 'delete',
      ok: false,
      error: { code: 'workspace/session-active', reason: 'workspace/session-active' },
    },
  ])
  expect(await pathExists(dir)).toBe(true)
})

it('无参清单只返回前 25 条，下一页能接着读完', async () => {
  const w = await setup({ enabled: true, list: 'allow' })
  const ids = Array.from({ length: 26 }, (_, i) => `session-page-${i}`)
  for (const sessionId of ids) await seedSession(w.home, { sessionId })
  await w.apply('delete', ids)
  const rows = await w.list()
  const cursor = pick(rows, 24).id
  await expect(w.run('list')).resolves.toMatchObject({
    items: rows.slice(0, 25).map(({ id }) => ({ id })),
    nextCursor: cursor,
  })
  await expect(w.run('list', { cursor })).resolves.toMatchObject({
    items: [{ id: pick(rows, 25).id }],
    nextCursor: null,
  })
})

it('恢复同样保护组内调用者，拒绝前不弹审批', async () => {
  const w = await setup({ enabled: true, restore: 'ask' })
  await seedSession(w.home, { sessionId: 'parent' })
  await seedSession(w.home, { sessionId: 'agent' })
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { parent: [{ sessionId: 'agent', projectDir: PROJECT_DIR }] },
  })
  await w.apply('delete', ['parent'])
  const { id } = pick(await w.list(), 0)
  await expect(w.run('restore', { ids: [id] })).rejects.toThrow('当前会话')
  expect(w.request).not.toHaveBeenCalled()
  expect(await w.manifest.list()).toHaveLength(2)
})

it('清单分页覆盖全部工作区，拒绝越界条数和失效游标', async () => {
  const w = await setup({ enabled: true, list: 'ask' })
  const ids = ['first', 'foreign', 'second']
  for (const sessionId of ids) await seedSession(w.home, { sessionId })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  await w.apply('delete', ids)
  const rows = await w.list()
  const first = pick(rows, 0)
  const second = pick(rows, 1)
  const third = pick(rows, 2)
  for (const limit of [0, 1.5, 101]) await expect(w.run('list', { limit })).rejects.toThrow(/limit.*1.*100/)
  await expect(w.run('list', { cursor: '' })).rejects.toThrow(/cursor.*1024/)
  expect(w.request).not.toHaveBeenCalled()
  await expect(w.run('list', { limit: 1 })).resolves.toMatchObject({
    items: [{ id: first.id }],
    nextCursor: first.id,
  })
  await expect(w.run('list', { limit: 1, cursor: first.id })).resolves.toMatchObject({
    items: [{ id: second.id }],
    nextCursor: second.id,
  })
  await expect(w.run('list', { limit: 1, cursor: second.id })).resolves.toMatchObject({
    items: [{ id: third.id }],
    nextCursor: null,
  })
  expect(w.request).toHaveBeenCalledTimes(3)
  await expect(w.run('list', { cursor: 'missing' })).rejects.toThrow('游标')
})

it('审批时调用方取消，即使随后获准也不写入，AbortError 不带宿主的取消原文', async () => {
  const w = await setup({ enabled: true, trash: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'one' })
  const controller = new AbortController()
  w.request.mockImplementationOnce(async () => {
    controller.abort(new Error('secret C:/private/sessions'))
    return 'allowed-once'
  })
  const move = pick([...w.tools.values()], 0)
  const result = move.execute(
    { ids: ['one'] },
    { agent: { id: 'caller', session: w.session }, callId: 'test', signal: controller.signal },
  )
  await expect(result).rejects.toMatchObject({ name: 'AbortError' })
  await expect(result).rejects.not.toThrow(/private|secret/)
  expect(await pathExists(dir)).toBe(true)
})

it('拒绝伪造的授权参数和缺失的身份，卸载会撤销正在等待的审批', async () => {
  const w = await setup({ enabled: true, trash: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'one' })
  const ids = ['one']
  await expect(w.run('move', { ids, approved: true })).rejects.toThrow()
  await expect(w.run('move', { ids, action: 'purge' })).rejects.toThrow()
  await expect(w.run('move', { ids: [] })).rejects.toThrow(/ids.*1.*100/)
  const invalid = w.run('move', { ids: ['one', 'two\u2028forged'] })
  await expect(invalid).rejects.toThrow(/ids\[1\]/)
  await expect(invalid).rejects.not.toThrow(/forged/)
  await expect(w.run('move', { ids }, '')).rejects.toThrow()
  expect(w.request).not.toHaveBeenCalled()
  w.request.mockImplementationOnce(({ signal }) => {
    w.dispose()
    expect(signal.aborted).toBe(true)
    return Promise.resolve('allowed-once')
  })
  await expect(w.run('move', { ids })).rejects.toThrow()
  expect(await pathExists(dir)).toBe(true)
})

it('整组审批展示标题和子会话；运行中的成员仍由原动作拦截', async () => {
  const w = await setup({ enabled: true, trash: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'parent' })
  const sub = await seedSession(w.home, { sessionId: 'child' })
  w.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { parent: [{ sessionId: 'child', projectDir: PROJECT_DIR }] },
  })
  w.host.titleOf.mockImplementation((id) => Promise.resolve(id === 'parent' ? '测试父标题' : '子会话名'))
  w.host.isLive.mockImplementation((id) => Promise.resolve(id === 'child'))
  await expect(w.run('move', { ids: ['parent'] })).resolves.toMatchObject([
    { ok: false, error: { code: 'sessiondelete/live' } },
  ])
  const { displayReason } = pick(w.request.mock.calls, 0)[0]
  expect(displayReason.zh).toContain('测试父标题')
  expect(displayReason.zh).toContain('child')
  expect(await pathExists(dir)).toBe(true)
  expect(await pathExists(sub)).toBe(true)
})

it('彻底删除也检查盘上后代并保护调用者', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  await seedSession(w.home, { sessionId: 'parent' })
  await w.apply('delete', ['parent'])
  const { id } = pick(await w.list(), 0)
  const stranded = { sessionId: 'session-agent', projectDir: PROJECT_DIR }
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { parent: [stranded] } })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('当前会话')
  expect(w.question).not.toHaveBeenCalled()
  expect(await w.list()).toHaveLength(1)
})

it('父条目已失效时拒绝按旧 id 恢复或彻底删除，孩子仍能单独处理', async () => {
  const w = await setup({ enabled: true, restore: 'ask', purge: 'confirm' }, true, true)
  await seedSession(w.home, { sessionId: 'child' })
  await w.apply('delete', ['child'])
  const child = pick(await w.manifest.list(), 0)
  await w.manifest.add({ ...child, parentEntryId: 'gone' })
  for (const action of ['restore', 'purge']) {
    await expect(w.run(action, { ids: ['gone'] })).rejects.toThrow('父条目')
  }
  expect(w.request).not.toHaveBeenCalled()
  expect(w.question).not.toHaveBeenCalled()
  await expect(w.run('restore', { ids: [child.id] })).resolves.toMatchObject([{ ok: true }])
})

it('确认期间恢复了目标，旧确认不再有效', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  const dir = await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.question.mockImplementationOnce(async (request: QuestionRequest) => {
    await w.apply('restore', [id])
    return { answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }] }
  })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('变化')
  expect(await pathExists(dir)).toBe(true)
})

it('未归账调用者与子代理不再按工作区校验，调用者保护仍覆盖整组', async () => {
  const w = await setup({ enabled: true, list: 'allow', preview: 'allow', trash: 'allow' })
  await seedSession(w.home, { sessionId: 'parent' })
  await seedSession(w.home, { sessionId: 'sub' })
  await seedSession(w.home, { sessionId: 'grand' })
  await seedSession(w.home, { sessionId: 'foreign-sub' })
  w.host.subagentMembersOf.mockImplementation((ids) =>
    Promise.resolve({
      available: true,
      value: Object.fromEntries(
        ids.map((id) => [id, id === 'parent' ? [{ sessionId: 'sub', projectDir: PROJECT_DIR }] : []]),
      ),
    }),
  )
  await expect(w.run('list', {}, 'sub')).resolves.toEqual({ items: [], nextCursor: null })
  await expect(w.run('list', {}, 'grand')).resolves.toEqual({ items: [], nextCursor: null })
  await expect(w.run('list', {}, 'plain-unattached')).resolves.toEqual({ items: [], nextCursor: null })
  await expect(w.run('list', {}, 'orphan')).resolves.toEqual({ items: [], nextCursor: null })
  await expect(w.run('list', {}, 'cycle-a')).resolves.toEqual({ items: [], nextCursor: null })
  await expect(w.run('preview', { ids: ['sub'] }, 'parent')).resolves.toMatchObject([
    { id: 'sub', members: [{ sessionId: 'sub' }] },
  ])
  await expect(w.run('preview', { ids: ['foreign-sub'] }, 'sub')).resolves.toMatchObject([
    { id: 'foreign-sub', members: [{ sessionId: 'foreign-sub' }] },
  ])
  await expect(w.run('move', { ids: ['parent'] }, 'sub')).rejects.toThrow('当前会话')
})

it('/capabilities 的 purgeSelection 反映真实注册状态，撤权或无 tools 均为 false', async () => {
  const caps = async (w: Awaited<ReturnType<typeof setup>>) => {
    const res = await w.dispatch({
      method: ROUTES.capabilities.method,
      rest: ROUTES.capabilities.path,
      search: new URLSearchParams(),
      body: null,
    })
    return res.kind === 'json' ? res.body : undefined
  }
  const denied = await setup({ enabled: true, purge: 'deny' })
  expect(denied.dispose.hasPurge()).toBe(false)
  expect(await caps(denied)).toMatchObject({ ok: true, value: { purgeSelection: false } })
  const manual = await setup({ enabled: true, purge: 'manual' })
  expect(manual.dispose.hasPurge()).toBe(true)
  expect(await caps(manual)).toMatchObject({ ok: true, value: { purgeSelection: true } })
  const confirm = await setup({ enabled: true, purge: 'confirm' })
  expect(confirm.dispose.hasPurge()).toBe(true)
  expect(await caps(confirm)).toMatchObject({ ok: true, value: { purgeSelection: true } })
  const off = await setup({ enabled: false, purge: 'manual' })
  expect(off.dispose.hasPurge()).toBe(false)
  expect(await caps(off)).toMatchObject({ ok: true, value: { purgeSelection: false } })
})

it('confirm 档严格校验问题卡答复：冲突、夹杂非字符串、附带文本或空答复均停止，既不删除也不发码', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  const malformedReplies: unknown[] = [
    { answers: [{ id: 'purge', selected: ['批准彻底删除', null] }] },
    {
      answers: [
        { id: 'purge', selected: ['批准彻底删除'] },
        { id: 'purge', selected: ['取消'] },
      ],
    },
    { answers: [{ id: 'purge', selected: ['批准彻底删除', '取消'] }] },
    { answers: [{ id: 'purge', selected: ['批准彻底删除'], freeText: '别删' }] },
    { answers: [{ id: 'purge', selected: ['批准彻底删除'], custom: '先别删' }] },
    { answers: [] },
    { answers: [{ id: 'other', selected: ['批准彻底删除'] }] },
  ]
  for (const reply of malformedReplies) {
    w.question.mockResolvedValueOnce(reply)
    await expect(w.run('purge', { ids: [id] })).rejects.toThrow('无效')
  }
  expect(await w.list()).toMatchObject([{ id }])
})

it('等待确认期间同一毫秒恢复并再移入，识别条目更替；无关组变化不连累', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  for (const sessionId of ['target', 'other']) await seedSession(w.home, { sessionId })
  await w.apply('delete', ['target', 'other'])
  const rows = await w.list()
  const target = pick(
    rows.filter((row) => row.sessionId === 'target'),
    0,
  )
  const other = pick(
    rows.filter((row) => row.sessionId === 'other'),
    0,
  )

  // 先验证目标同一毫秒恢复并再移入（entryId / deletedAt / title 全相等）：旧确认必须失效
  w.question.mockImplementationOnce(async (request: QuestionRequest) => {
    await w.apply('restore', [target.id])
    await w.apply('delete', ['target'])
    return { answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }] }
  })
  await expect(w.run('purge', { ids: [target.id] })).rejects.toThrow('变化')
  expect((await w.list()).map((row) => row.id)).toContain(target.id)

  // 再验证等待期间仅无关组变化，目标组仍可照常完成
  w.question.mockImplementationOnce(async (request: QuestionRequest) => {
    await w.apply('restore', [other.id])
    return { answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }] }
  })
  await expect(w.run('purge', { ids: [target.id] })).resolves.toMatchObject([{ id: target.id, ok: true }])
  expect(await w.list()).toEqual([])
})

it('仅发码在读取关联成员期间发生同毫秒恢复再移入，旧快照不得签发清单码', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.host.subagentMembersOf.mockImplementationOnce(async () => {
    await w.apply('restore', [id])
    await w.apply('delete', ['one'])
    return { available: true, value: { one: [] } }
  })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('变化')
  expect(await w.list()).toMatchObject([{ id }])
  const fresh = codeOf(await w.run('purge', { ids: [id] }))
  expect((await w.lookup(fresh)).body).toMatchObject({ ok: true, value: { entries: [{ id }] } })
})

it('确认卡关闭前同名目录被替换，拒绝为旧范围降级发码', async () => {
  const w = await setup({ enabled: true, purge: 'confirm' }, false, true)
  const spec = { sessionId: 'one' }
  const target = await seedTrashDir(w.home, spec, 1000)
  const { id } = pick(await w.list(), 0)
  w.question.mockImplementationOnce(async () => {
    await w.fs.rename(target.dir, w.home + '/previous')
    await seedTrashDir(w.home, spec, 1000)
    throw Object.assign(new Error('closed'), { code: 'ASK_CANCELLED' })
  })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('变化')
  expect(await pathExists(target.dir)).toBe(true)
  expect(w.host.unarchive).not.toHaveBeenCalled()
})

it('仅发码期间宿主新增盘上后代，拒绝旧范围，再次请求可以签发', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'parent' })
  await w.apply('delete', ['parent'])
  const { id } = pick(await w.list(), 0)
  w.host.subagentMembersOf.mockImplementationOnce(async () => {
    await seedSession(w.home, { sessionId: 'child' })
    w.host.subagentMembersOf.mockResolvedValue({
      available: true,
      value: { parent: [{ sessionId: 'child', projectDir: PROJECT_DIR }] },
    })
    return { available: true, value: { parent: [] } }
  })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('变化')
  const fresh = codeOf(await w.run('purge', { ids: [id] }))
  expect((await w.lookup(fresh)).body).toMatchObject({ ok: true, value: { entries: [{ id }] } })
})

it.each(['confirm', 'manual'] as const)('同名目录被替换而清册不变，已给出的 %s 授权失效', async (purge) => {
  const w = await setup({ enabled: true, purge }, false, true)
  const spec = { sessionId: 'one' }
  const target = await seedTrashDir(w.home, spec, 1000)
  const { id } = pick(await w.list(), 0)
  const replace = async () => {
    await w.fs.rename(target.dir, w.home + '/previous')
    await seedTrashDir(w.home, spec, 1000)
  }
  if (purge === 'confirm') {
    w.question.mockImplementationOnce(async (request) => {
      await replace()
      return { answers: [{ id: 'purge', selected: [approvalIntentOf(request).approve] }] }
    })
    await expect(w.run('purge', { ids: [id] })).rejects.toThrow('变化')
  } else {
    const code = codeOf(await w.run('purge', { ids: [id] }))
    await replace()
    expect((await w.lookup(code)).body).toMatchObject({ ok: true, value: { entries: [] } })
    expect((await w.manual(code, [id])).body.ok).toBe(false)
  }
  expect(await pathExists(target.dir)).toBe(true)
  expect(w.host.unarchive).not.toHaveBeenCalled()
})

it('对账摘行后同毫秒重建条目，清单码失效', async () => {
  const w = await setup({ enabled: true, purge: 'manual' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  const code = codeOf(await w.run('purge', { ids: [id] }))

  // 模拟外部删掉回收站目录并触发对账摘行，随后同毫秒再移入
  await rm(`${w.home}/session-trash/${id}`, { recursive: true })
  expect(await w.list()).toEqual([])
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  expect(await w.list()).toMatchObject([{ id }])
  expect((await w.lookup(code)).body).toEqual({ ok: true, value: { total: 1, entries: [] } })
  expect((await w.manual(code, [id])).body.ok).toBe(false)
})

it('dsd_move 复用入队后已核对的标题与成员，缺失根不再回查宿主，跨等待仍重新复核', async () => {
  // allow：2 根 + 1 子，每条仅读 1 次 titleOf，不触发 batchSessionSnapshot
  const allow = await setup({ enabled: true, trash: 'allow' })
  for (const sessionId of ['a', 'b', 'kid']) await seedSession(allow.home, { sessionId })
  allow.host.subagentMembersOf.mockResolvedValue({
    available: true,
    value: { a: [{ sessionId: 'kid', projectDir: PROJECT_DIR }], b: [] },
  })
  allow.host.titleOf.mockImplementation(async (id) => `标题-${id}`)
  const allowResult = await allow.run('move', { ids: ['a', 'b'] })
  expect(allowResult).toMatchObject([
    { id: 'a', ok: true },
    { id: 'b', ok: true },
  ])
  expect(allow.host.batchSessionSnapshot).not.toHaveBeenCalled()
  expect(allow.host.titleOf).toHaveBeenCalledTimes(3)
  expect((await allow.manifest.list()).map((row) => [row.sessionId, row.title]).sort()).toEqual([
    ['a', '标题-a'],
    ['b', '标题-b'],
    ['kid', '标题-kid'],
  ])

  // ask：2 独立根，等待前 2 次 + 入队后 2 次 = 4 次，写入不再重复读
  const ask = await setup({ enabled: true, trash: 'ask' })
  for (const sessionId of ['a', 'b']) await seedSession(ask.home, { sessionId })
  ask.host.subagentMembersOf.mockResolvedValue({ available: true, value: { a: [], b: [] } })
  ask.host.titleOf.mockImplementation(async (id) => `标题-${id}`)
  await expect(ask.run('move', { ids: ['a', 'b'] })).resolves.toMatchObject([
    { id: 'a', ok: true },
    { id: 'b', ok: true },
  ])
  expect(ask.host.titleOf).toHaveBeenCalledTimes(4)

  // 缺失根在入队核对后不再回查 projectDirOf（即使宿主之后返回存在）
  const missing = await setup({ enabled: true, trash: 'allow' })
  let calls = 0
  missing.host.projectDirOf.mockImplementation(async () => {
    calls += 1
    return calls === 1 ? undefined : PROJECT_DIR
  })
  missing.host.subagentMembersOf.mockResolvedValue({ available: true, value: { gone: [] } })
  await expect(missing.run('move', { ids: ['gone'] })).resolves.toMatchObject([
    { id: 'gone', ok: false, error: { code: 'sessiondelete/not-found' } },
  ])
  expect(calls).toBe(1)
})
