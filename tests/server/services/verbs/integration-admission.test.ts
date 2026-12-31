import { lstat, mkdir, mkdtemp, open, opendir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { slicesOf } from '../../../../src/server/routes/dispatch.js'
import { applyDelete } from '../../../../src/server/services/verbs/delete-session.js'
import { checkBindings } from '../../../../src/server/services/verbs/integration-admission.js'
import { createFakeDeps } from '../../../support/fake-deps.js'

vi.mock('node:fs/promises', { spy: true })

it('虚拟目录的绑定复核不访问本机文件系统，收窄到核心和永久删除面后仍然隔离', async () => {
  vi.clearAllMocks()
  const { deps } = createFakeDeps()
  const { core, removal } = slicesOf(deps)
  for (const slice of [deps, core, removal]) await checkBindings(slice, ['session-a'])
  expect(lstat).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
  expect(opendir).not.toHaveBeenCalled()
})

it('指定真实临时目录后，复核能看到新写入的第三方绑定', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'dsd-admission-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const { deps } = createFakeDeps({ home })
  await checkBindings(deps, ['session-a'])
  await mkdir(join(home, 'bot'))
  await writeFile(
    join(home, 'bot', 'state.json'),
    JSON.stringify({ version: 1, bots: { current: { sessionId: 'a' } } }),
  )
  await expect(checkBindings(deps, ['session-a'])).rejects.toMatchObject({ code: 'sessiondelete/live' })
})

it('绑定未变时复用解析结果，已受保护的归属不重复占用缓存容量', async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), 'dsd-admission-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const { core, removal } = slicesOf(createFakeDeps({ home }).deps)
  const dir = join(home, 'integrations', 'dsh-qq', 'bots', 'demo')
  await mkdir(dir, { recursive: true })
  const sessions = Object.fromEntries(Array.from({ length: 12_501 }, (_, i) => [`chat${i}`, `id${i}`]))
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, sessions }))
  vi.mocked(open).mockClear()
  await checkBindings(core, ['free'])
  await expect(checkBindings(removal, ['session-id12500'])).rejects.toMatchObject({ code: 'sessiondelete/live' })
  expect(open).toHaveBeenCalledTimes(1)
})

it('摘工作区后出现新绑定，搬目录前仍会拒绝并挂回原工作区', async () => {
  const { deps, host, fs, manifest } = createFakeDeps({ projectDirOf: '--p--', workspaceOf: 'ws' })
  let bound = false
  host.detach.mockImplementation(async () => {
    bound = true
  })
  const readBindingProtection = async () => ({
    stamp: bound ? 'changed' : 'initial',
    ids: new Set(bound ? ['a'] : []),
    whole: new Set<string>(),
    incomplete: false,
  })
  expect(await applyDelete({ ...deps, readBindingProtection }, ['session-a'])).toMatchObject([
    { id: 'session-a', action: 'delete', ok: false, error: { code: 'sessiondelete/live' } },
  ])
  expect(fs.rename).not.toHaveBeenCalled()
  expect(host.attach).toHaveBeenCalledWith('session-a', 'ws', 'if-unassigned')
  expect(await manifest.list()).toEqual([])
})

it('读端只提供绑定事实，来源不完整时仍拒绝，整段保护只限制普通移入', async () => {
  const { deps } = createFakeDeps()
  let incomplete = true
  const readBindingProtection = async () => ({
    stamp: 'group',
    ids: new Set<string>(),
    whole: new Set(['a']),
    incomplete,
  })
  const { core, removal } = slicesOf({ ...deps, readBindingProtection })
  await expect(checkBindings(removal, ['a'])).rejects.toMatchObject({ code: 'sessiondelete/io' })
  incomplete = false
  await expect(checkBindings(core, ['session-a'], 'ordinary-move')).rejects.toMatchObject({
    code: 'sessiondelete/live',
  })
  await expect(checkBindings(core, ['session-a'])).resolves.toBe('group')
})
