import { afterEach, expect, it, vi } from 'vitest'
import { registerAgentTools, type AgentTool, type ApprovalRequest } from '../../../src/server/routes/agent-tools.js'
import { AGENT_OFF, type AgentPermissions } from '../../../src/shared/wire.js'
import { DEFAULT_CONFIG } from '../../../src/server/config.js'
import { pick } from '../../support/fixture.js'
import { createWorld } from './support/api.js'
import { PROJECT_DIR, WORKSPACE_ID, seedSession, pathExists } from './support/world.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function setup(patch: Partial<AgentPermissions>, withApproval = true) {
  const w = await createWorld({
    config: { ...DEFAULT_CONFIG, agent: { ...AGENT_OFF, ...patch } },
    host: { workspaceOf: WORKSPACE_ID, projectDirOf: PROJECT_DIR },
  })
  const tools = new Map<string, AgentTool>()
  const request = vi.fn((_question: ApprovalRequest) => Promise.resolve('allowed-once'))
  const session = {}
  const approval = {
    request,
    config: { policy: 'ask' },
    overrideOf: vi.fn((_session: unknown): string | undefined => undefined),
  }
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
  )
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
  return { ...w, tools, request, approval, session, dispose, run }
}

it('彻底删除保留宿主审批，区分会话策略、审批拒绝、取消和无通道，未获准均不写入', async () => {
  const w = await setup({ enabled: true, purge: 'ask' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  const purge = () => w.run('purge', { ids: [id] })
  w.request.mockResolvedValue('rejected')
  w.approval.overrideOf.mockReturnValueOnce('never')
  await expect(purge()).rejects.toThrow(/never.*ask.*界面/)
  expect(w.approval.overrideOf).toHaveBeenCalledWith(w.session)
  w.approval.config.policy = 'never'
  await expect(purge()).rejects.toThrow(/never.*ask/)
  w.approval.overrideOf.mockReturnValueOnce('ask')
  const rejected = purge()
  await expect(rejected).rejects.toThrow('拒绝')
  await expect(rejected).rejects.not.toThrow('never')
  w.approval.overrideOf.mockImplementationOnce(() => {
    throw new Error('private path')
  })
  await expect(purge()).rejects.toThrow(/未获得.*批准.*ask/)
  w.request.mockResolvedValueOnce('cancelled')
  await expect(purge()).rejects.toThrow('取消')
  w.request.mockResolvedValueOnce('unavailable')
  await expect(purge()).rejects.toThrow('审批通道')
  w.request.mockResolvedValueOnce('allowed-always')
  await expect(purge()).rejects.toThrow('未获得')
  expect(w.request).toHaveBeenCalledTimes(7)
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
  const w = await setup({ enabled: true, purge: 'ask' })
  await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.request.mockResolvedValueOnce('rejected')
  delete (w.approval as { overrideOf?: unknown }).overrideOf
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow(/未获得.*批准.*ask/)
  expect(await w.list()).toMatchObject([{ id }])
})

it('全部授权时只公开五个插件专属名称，审批也使用已注册名称', async () => {
  const w = await setup({ enabled: true, list: 'ask', preview: 'ask', trash: 'ask', restore: 'ask', purge: 'ask' })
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

it('预览与移入共用子会话闭包，不能借父会话删除自己或跨工作区操作', async () => {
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
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'parent' ? 'foreign' : WORKSPACE_ID))
  await expect(w.run('move', { ids: ['parent'] })).rejects.toThrow('工作区')
  expect(await pathExists(dir)).toBe(true)
  expect(w.request).not.toHaveBeenCalled()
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

it('预览审批前先核对工作区，越界目标不请求批准；范围内才带整组询问', async () => {
  const w = await setup({ enabled: true, preview: 'ask' })
  await seedSession(w.home, { sessionId: 'foreign' })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { foreign: [] } })
  await expect(w.run('preview', { ids: ['foreign'] })).rejects.toThrow('工作区')
  expect(w.request).not.toHaveBeenCalled()
  w.host.workspaceOf.mockResolvedValue(WORKSPACE_ID)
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

it('预览审批等待时工作区或组成员变化，不返回旧范围或未获准的新标题', async () => {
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
  w.request.mockImplementationOnce(async () => {
    w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'session-agent' ? 'other' : WORKSPACE_ID))
    return 'allowed-once'
  })
  await expect(w.run('preview', { ids: ['parent'] })).rejects.toThrow('工作区')
  expect(w.request).toHaveBeenCalledTimes(2)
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

it('真实目录：批量移入逐条回执，清单只含本工作区，用条目 id 恢复及按次彻底删除', async () => {
  const w = await setup({ enabled: true, list: 'allow', trash: 'allow', restore: 'allow', purge: 'ask' })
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
  await expect(w.run('list')).resolves.toMatchObject({ items: [{}, {}], nextCursor: null })
  await expect(w.run('restore', { ids: [one.id] })).resolves.toMatchObject([{ ok: true }])
  expect(await pathExists(dir)).toBe(true)
  expect(w.request).not.toHaveBeenCalled()
  w.request.mockResolvedValueOnce('unavailable')
  await expect(w.run('purge', { ids: [two.id] })).rejects.toThrow()
  expect(await w.list()).toHaveLength(2)
  await expect(w.run('purge', { ids: [two.id] })).resolves.toMatchObject([{ ok: true, value: { removed: 1 } }])
  expect(pick(w.request.mock.calls, 1)[0].reason).toContain(two.id)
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
    w.host.workspaceOf.mockRejectedValueOnce(Object.assign(new Error('secret ' + path), { code }))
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

it('清单在工作区内分页，拒绝越界条数和其他工作区的游标', async () => {
  const w = await setup({ enabled: true, list: 'ask' })
  const ids = ['first', 'foreign', 'second']
  for (const sessionId of ids) await seedSession(w.home, { sessionId })
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(id === 'foreign' ? 'other' : WORKSPACE_ID))
  await w.apply('delete', ids)
  const rows = await w.list()
  const local = rows.filter((row) => row.sessionId !== 'foreign')
  const first = pick(local, 0)
  const second = pick(local, 1)
  for (const limit of [0, 1.5, 101]) await expect(w.run('list', { limit })).rejects.toThrow()
  expect(w.request).not.toHaveBeenCalled()
  await expect(w.run('list', { limit: 1 })).resolves.toMatchObject({
    items: [{ id: first.id }],
    nextCursor: first.id,
  })
  await expect(w.run('list', { limit: 1, cursor: first.id })).resolves.toMatchObject({
    items: [{ id: second.id }],
    nextCursor: null,
  })
  expect(w.request).toHaveBeenCalledTimes(2)
  const foreign = pick(
    rows.filter((row) => row.sessionId === 'foreign'),
    0,
  )
  await expect(w.run('list', { cursor: foreign.id })).rejects.toThrow('游标')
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
  await expect(w.run('move', { ids: ['one\u2028forged'] })).rejects.toThrow()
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

it('彻底删除也检查盘上后代，保护调用者且拒绝跨工作区的目标', async () => {
  const w = await setup({ enabled: true, purge: 'ask' })
  await seedSession(w.home, { sessionId: 'parent' })
  await w.apply('delete', ['parent'])
  const { id } = pick(await w.list(), 0)
  const stranded = { sessionId: 'session-agent', projectDir: PROJECT_DIR }
  w.host.subagentMembersOf.mockResolvedValue({ available: true, value: { parent: [stranded] } })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('当前会话')
  w.host.workspaceOf.mockResolvedValue('another')
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('工作区')
  expect(w.request).not.toHaveBeenCalled()
  expect(await w.list()).toHaveLength(1)
})

it('父条目已失效时拒绝按旧 id 恢复或彻底删除，孩子仍能单独处理', async () => {
  const w = await setup({ enabled: true, restore: 'ask', purge: 'ask' })
  await seedSession(w.home, { sessionId: 'child' })
  await w.apply('delete', ['child'])
  const child = pick(await w.manifest.list(), 0)
  await w.manifest.add({ ...child, parentEntryId: 'gone' })
  for (const action of ['restore', 'purge']) {
    await expect(w.run(action, { ids: ['gone'] })).rejects.toThrow('父条目')
  }
  expect(w.request).not.toHaveBeenCalled()
  await expect(w.run('restore', { ids: [child.id] })).resolves.toMatchObject([{ ok: true }])
})

it('审批期间恢复了目标，旧批准不再有效', async () => {
  const w = await setup({ enabled: true, purge: 'ask' })
  const dir = await seedSession(w.home, { sessionId: 'one' })
  await w.apply('delete', ['one'])
  const { id } = pick(await w.list(), 0)
  w.request.mockImplementationOnce(async () => {
    await w.apply('restore', [id])
    return 'allowed-once'
  })
  await expect(w.run('purge', { ids: [id] })).rejects.toThrow('变化')
  expect(await pathExists(dir)).toBe(true)
})

it('未归账的委派子代理沿 parentSession 解析工作区；嵌套子代理、目标子代理与防环/孤儿拒绝均按边界生效', async () => {
  const w = await setup({ enabled: true, list: 'allow', preview: 'allow', trash: 'allow' })
  await seedSession(w.home, { sessionId: 'parent' })
  await seedSession(w.home, { sessionId: 'sub' })
  await seedSession(w.home, { sessionId: 'grand' })
  await seedSession(w.home, { sessionId: 'foreign-sub' })
  const attached: Record<string, string> = { parent: WORKSPACE_ID, 'foreign-parent': 'other' }
  const parents: Record<string, string> = {
    sub: 'parent',
    grand: 'sub',
    'foreign-sub': 'foreign-parent',
    orphan: 'gone-parent',
    'cycle-a': 'cycle-b',
    'cycle-b': 'cycle-a',
  }
  w.host.workspaceOf.mockImplementation((id) => Promise.resolve(attached[id]))
  w.host.subagentParentOf.mockImplementation((id) => Promise.resolve(parents[id]))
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
  await expect(w.run('preview', { ids: ['sub'] }, 'parent')).resolves.toMatchObject([
    { id: 'sub', members: [{ sessionId: 'sub' }] },
  ])
  await expect(w.run('preview', { ids: ['foreign-sub'] }, 'sub')).rejects.toThrow('工作区')
  await expect(w.run('move', { ids: ['parent'] }, 'sub')).rejects.toThrow('当前会话')
  await expect(w.run('list', {}, 'plain-unattached')).rejects.toThrow('无法确定调用会话的工作区')
  await expect(w.run('list', {}, 'orphan')).rejects.toThrow('无法确定调用会话的工作区')
  await expect(w.run('list', {}, 'cycle-a')).rejects.toThrow('无法确定调用会话的工作区')
})
