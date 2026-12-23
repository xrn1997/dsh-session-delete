import { describe, expect, it, vi } from 'vitest'
import { confirmPurge, formatLocalTime, type UserQuestionsService } from '../../../src/server/routes/agent-approval.js'

type Targets = Parameters<typeof confirmPurge>[2]
type Member = Targets[number]['members'][number]
type QuestionRequest = Parameters<UserQuestionsService['ask']>[0]

const signal = (): AbortSignal => new AbortController().signal

function member(sessionId: string, title: string, over: Partial<Member> = {}): Member {
  return { sessionId, projectDir: '--C-dev-p--', title, ...over }
}

function target(id: string, root: Member, children: readonly Member[] = []): Targets[number] {
  return {
    id,
    members: [
      {
        ...member(root.sessionId, root.title, {
          entryId: id,
          groupId: id,
          deletedAt: 1_700_000_000_000,
          sizeBytes: 1024,
        }),
        ...root,
      },
      ...children,
    ],
  }
}

function approveService(): { service: UserQuestionsService; ask: ReturnType<typeof vi.fn> } {
  const ask = vi.fn((request: QuestionRequest) =>
    Promise.resolve({
      answers: [{ id: request.questions[0]?.id ?? 'purge', selected: ['批准彻底删除'] }],
    }),
  )
  return { service: { ask }, ask }
}

describe('彻底删除确认卡', () => {
  it('明细完整展示组、成员、项目、移入时间与清册合计，继续严格遵守双选项', async () => {
    const { service, ask } = approveService()
    const targets: Targets = [
      {
        id: 'root-entry-1',
        members: [
          member('root-1', '根 `标题`\n伪造', {
            entryId: 'root-entry-1',
            groupId: 'root-entry-1',
            deletedAt: 1_700_000_000_000,
            sizeBytes: 1024,
          }),
          member('kid-1', '子会话', { entryId: 'kid-entry-1', groupId: 'root-entry-1', sizeBytes: 512 }),
          member('stranded-1', '残留'),
        ],
      },
      {
        id: 'root-entry-2',
        members: [
          member('root-2', '', {
            projectDir: '_no-cwd',
            entryId: 'root-entry-2',
            groupId: 'root-entry-2',
            deletedAt: 1_700_000_123_000,
            sizeBytes: 2048,
          }),
        ],
      },
    ]
    await expect(confirmPurge(service, 'agent', targets, signal())).resolves.toEqual({ status: 'approved' })
    expect(ask).toHaveBeenCalledTimes(1)
    const request = ask.mock.calls[0]?.[0] as QuestionRequest
    expect(request.timeoutMs).toBe(300_000)
    const question = request.questions[0]
    expect(question?.options).toEqual([{ label: '批准彻底删除' }, { label: '取消' }])
    expect(question?.intent).toMatchObject({
      kind: 'approval',
      approve: '批准彻底删除',
      reject: '取消',
      display: { approve: { en: 'Permanently delete', zh: '批准彻底删除' } },
    })
    expect(question?.detail).toBe(question?.intent?.display?.detail?.zh)
    const zh = question?.intent?.display?.detail?.zh ?? ''
    const en = question?.intent?.display?.detail?.en ?? ''
    expect(zh).toContain('共 2 组 / 4 条会话（含 1 条在册子会话、1 条盘上残留后代）。')
    expect(zh).toContain('移入时清册合计约 3.5KB（不含盘上残留后代，不等于实际释放量）。')
    expect(zh).toContain(
      `1. "根 '标题' 伪造"（项目："C-dev-p" · 移入 ${formatLocalTime(1_700_000_000_000)} · 约 1.5KB）`,
    )
    expect(zh).toContain('条目 "root-entry-1" · 根会话 "root-1"')
    expect(zh).not.toContain('`标题`')
    // 根标题在每组只出现一次，不再在根会话行重复
    expect(zh.match(/根 '标题' 伪造/gu)).toHaveLength(1)
    expect(zh).toContain('关联子会话（2 条）：')
    expect(zh).toContain('在册子会话 "kid-1" "子会话"')
    expect(zh).toContain('盘上残留后代 "stranded-1" "残留"')
    expect(zh).toContain(`2. "无标题会话"（项目：未分组 · 移入 ${formatLocalTime(1_700_000_123_000)} · 约 2.0KB）`)
    expect(zh).toContain('条目 "root-entry-2" · 会话 "root-2"')
    expect(zh).toContain('点「批准彻底删除」立即永久删除；点「取消」直接终止；关闭此卡片、超时或无界面时不会删除')
    expect(en).toContain('2 trash groups / 4 sessions (1 in-ledger child session, 1 stranded child).')
    expect(en).toContain(
      'Ledger total at move time: about 3.5KB (excludes stranded children; not the actual freed bytes).',
    )
    expect(en).toContain(`Project: "C-dev-p" · Moved ${formatLocalTime(1_700_000_000_000)} · ~1.5KB`)
    expect(en).toContain('Project: ungrouped')
    expect(en).toContain('Dependent children (2):')
    expect(en).toContain('in-ledger child "kid-1"')
    expect(en).toContain('stranded child "stranded-1"')
    expect(en).toContain('untitled session')
    expect(en).toContain('Choose "Permanently delete" to delete now, or "Cancel" to stop.')
  })

  it('超过组数、成员数或详情字数上限都短路转 manual-required（scope-too-large），不调用问题卡', async () => {
    const { service, ask } = approveService()
    const manyGroups: Targets = Array.from({ length: 6 }, (_, index) =>
      target(`group-${index}`, member(`root-${index}`, `标题 ${index}`)),
    )
    await expect(confirmPurge(service, 'agent', manyGroups, signal())).resolves.toEqual({
      status: 'manual-required',
      reason: 'scope-too-large',
    })

    const kids = Array.from({ length: 15 }, (_, index) => member(`kid-${index}`, `子 ${index}`))
    const manyMembers: Targets = [target('group-0', member('root-0', '根'), kids)]
    await expect(confirmPurge(service, 'agent', manyMembers, signal())).resolves.toEqual({
      status: 'manual-required',
      reason: 'scope-too-large',
    })

    const longId = (prefix: string): string => prefix + 'x'.repeat(240)
    const longTargets: Targets = Array.from({ length: 5 }, (_, index) => ({
      id: `g-${index}`,
      members: [
        member(longId(`r${index}-`), 't'.repeat(90), {
          entryId: `g-${index}`,
          groupId: `g-${index}`,
          deletedAt: 1,
          sizeBytes: 1,
        }),
        member(longId(`a${index}-`), 't'.repeat(90), { entryId: `e-${index}-a`, groupId: `g-${index}` }),
        member(longId(`b${index}-`), 't'.repeat(90), { entryId: `e-${index}-b`, groupId: `g-${index}` }),
      ],
    }))
    await expect(confirmPurge(service, 'agent', longTargets, signal())).resolves.toEqual({
      status: 'manual-required',
      reason: 'scope-too-large',
    })
    expect(ask).not.toHaveBeenCalled()
  })

  it('边界恰好等于上限（5 组、15 条成员）不短路，照常弹确认卡', async () => {
    const five = approveService()
    const fiveGroups = Array.from({ length: 5 }, (_, index) =>
      target(`group-${index}`, member(`root-${index}`, `标题${index}`)),
    )
    await expect(confirmPurge(five.service, 'agent', fiveGroups, signal())).resolves.toEqual({ status: 'approved' })
    expect(five.ask).toHaveBeenCalledTimes(1)

    const fifteen = approveService()
    const kids = Array.from({ length: 14 }, (_, index) => member(`kid-${index}`, `子${index}`))
    await expect(
      confirmPurge(fifteen.service, 'agent', [target('group-0', member('root-0', '根'), kids)], signal()),
    ).resolves.toEqual({ status: 'approved' })
    expect(fifteen.ask).toHaveBeenCalledTimes(1)
  })

  it('插件侧 5 分钟兜底：旧宿主忽略 timeoutMs/signal 时按时返回 confirm-timeout，迟到批准不生效', async () => {
    vi.useFakeTimers()
    try {
      let resolveAsk!: (value: unknown) => void
      let seenSignal: AbortSignal | undefined
      const ask = vi.fn((request: QuestionRequest) => {
        seenSignal = request.signal
        return new Promise<unknown>((resolve) => {
          resolveAsk = resolve
        })
      })
      const pending = confirmPurge({ ask }, 'agent', [target('group-0', member('root-0', '根'))], signal())
      await vi.advanceTimersByTimeAsync(300_000)
      await expect(pending).resolves.toEqual({ status: 'manual-required', reason: 'confirm-timeout' })
      expect(seenSignal?.aborted).toBe(true)
      resolveAsk({ answers: [{ id: 'purge', selected: ['批准彻底删除'] }] })
      await Promise.resolve()
      await expect(pending).resolves.toEqual({ status: 'manual-required', reason: 'confirm-timeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('按宿主错误码分流原因：超时 / 关闭 / 无界面与子代理 / 服务缺席', async () => {
    const only = [target('group-0', member('root-0', '根'))]
    const rejecting = (error: Error): UserQuestionsService => ({
      ask: vi.fn(() => Promise.reject(error)),
    })
    for (const [error, reason] of [
      [Object.assign(new Error('timeout'), { code: 'ASK_TIMED_OUT' }), 'confirm-timeout'],
      [Object.assign(new Error('closed'), { code: 'ASK_CANCELLED' }), 'confirm-dismissed'],
      [Object.assign(new Error('no provider'), { code: 'NO_PROVIDER' }), 'confirm-unavailable'],
      [Object.assign(new Error('delegated'), { code: 'DELEGATED_CALLER' }), 'confirm-unavailable'],
      [Object.assign(new Error('not live'), { code: 'CALLER_NOT_LIVE' }), 'confirm-unavailable'],
    ] as const) {
      await expect(confirmPurge(rejecting(error), 'agent', only, signal())).resolves.toEqual({
        status: 'manual-required',
        reason,
      })
    }
    await expect(confirmPurge(undefined, 'agent', only, signal())).resolves.toEqual({
      status: 'manual-required',
      reason: 'confirm-unavailable',
    })
  })

  it('明确拒绝与无效答复仍抛错；父信号中止优先抛出原中止原因', async () => {
    const only = [target('group-0', member('root-0', '根'))]
    const reject = vi.fn(() => Promise.resolve({ answers: [{ id: 'purge', selected: ['取消'] }] }))
    await expect(confirmPurge({ ask: reject }, 'agent', only, signal())).rejects.toThrow('拒绝')
    const invalid = vi.fn(() => Promise.resolve({ answers: [{ id: 'purge', selected: [] }] }))
    await expect(confirmPurge({ ask: invalid }, 'agent', only, signal())).rejects.toThrow('无效')

    const controller = new AbortController()
    const hang = vi.fn(() => new Promise(() => {}))
    const pending = confirmPurge({ ask: hang }, 'agent', only, controller.signal)
    const reason = new Error('stop now')
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
  })

  it('契约/参数异常不静默伪装成关闭降级：记录告警并抛出明确错误', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      for (const code of ['BAD_INTENT', 'INVALID_PARAMS', 'BAD_TIMEOUT', 'EMPTY_QUESTIONS']) {
        const service: UserQuestionsService = {
          ask: vi.fn(() => Promise.reject(Object.assign(new Error(`bad ${code}`), { code }))),
        }
        await expect(
          confirmPurge(service, 'agent', [target('group-0', member('root-0', '根'))], signal()),
        ).rejects.toThrow('确认界面参数不兼容')
      }
      expect(warn).toHaveBeenCalledTimes(4)
      expect(warn).toHaveBeenCalledWith('[dsh-session-delete] userQuestions contract error:', expect.anything())
    } finally {
      warn.mockRestore()
    }
  })
})
