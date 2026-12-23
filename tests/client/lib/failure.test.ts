import { afterEach, describe, expect, it } from 'vitest'
import { installFailureTranslator, localizeFailure, localizedFailure } from '../../../src/client/lib/failure.js'
import { zhTranslate } from '../../../src/client/lib/copy.js'
import enData from '../../../src/client/lib/copy-data.en.json'
import { ATTACHMENT_CLEANUP_SCHEMA } from '../../../src/shared/apply-values.js'
import type { RemoteFailure } from '../../../src/shared/wire.js'
import { readReceipt, summarizeReceipt, attachmentSkippedSentence } from '../../../src/client/api/receipt.js'
import { englishTranslate } from '../support/locale.js'

const running = (): RemoteFailure => ({
  code: 'sessiondelete/live',
  message: '会话正在运行：s1',
  details: { text: { code: 'session-running', params: { id: 's1' } } },
})

afterEach(() => {
  // 翻译器是进程级的一次性装配：每个用例跑完都回到内置 zh，别把语言漏给同文件后面的用例。
  installFailureTranslator(zhTranslate)
})

describe('失败文案的本地化', () => {
  it('未装配翻译器时按内置 zh 出话（与 copy 的缺省一致）', () => {
    expect(localizedFailure(running())).toBe(zhTranslate('failure.session-running'))
  })

  it('装配英文后同一条失败改出英文，码与原文都还在（诊断不丢）', () => {
    installFailureTranslator(englishTranslate())
    const failure = localizeFailure(running())
    expect(failure.message).toBe(enData['failure.session-running'])
    expect(failure.code).toBe('sessiondelete/live')
    expect(failure.details?.text).toEqual({ code: 'session-running', params: { id: 's1' } })
  })

  it('没有码就回退协议原文（老服务端 / 未知码都不能变成键名或空句）', () => {
    expect(localizedFailure({ code: 'sessiondelete/io', message: '原文' })).toBe('原文')
    expect(
      localizedFailure({ code: 'sessiondelete/io', message: '原文', details: { text: { code: 'future-code' } } }),
    ).toBe('原文')
  })

  it('数组参数按该语言的列表分隔符拼接（标点归语言，不归协议）', () => {
    installFailureTranslator(englishTranslate())
    const text = localizedFailure({
      code: 'sessiondelete/io',
      message: '原文',
      details: { text: { code: 'rollback-incomplete', params: { reasons: ['a', 'b'] } } },
    })
    // 期望值从字典派生：只钉「按该语言的分隔符拼」，改文案不该让这条红。
    expect(text).toContain(`a${enData['list.separator']}b`)
  })
})

it('批量成功信封内的失败条与部分清理原因按界面语言显示，旧回执保留原文', () => {
  const t = englishTranslate()
  installFailureTranslator(t)
  const raw = '读不到；日志'
  const attachments = {
    removed: 1,
    freedBytes: 0,
    failed: 0,
    skipped: raw,
    skipReasons: [{ raw, text: { code: 'cleanup-logs' as const, params: { count: 2 } } }],
  }
  const receipt = readReceipt(
    'purge',
    ['a', 'b'],
    [
      { id: 'a', action: 'purge', ok: false, error: running() },
      { id: 'b', action: 'purge', ok: true, value: { removed: 1, freedBytes: 0, attachments } },
    ],
  )
  const { summary, failures } = summarizeReceipt(receipt)
  expect(failures.get('a')).toBe(enData['failure.session-running'])
  const cleanup = summary.attachmentCleanup
  if (!cleanup) throw new Error('缺附件读数')
  expect(attachmentSkippedSentence(cleanup, t)).toContain(enData['failure.cleanup-logs'].replace('{count}', '2'))
  expect(attachmentSkippedSentence({ ...cleanup, skipped: 'legacy' }, t)).toContain('legacy')
})

it('引用源与请求缓存两条结构化跳过原因按界面语言并列显示', () => {
  const t = englishTranslate()
  installFailureTranslator(t)
  const rawRefs = '读不到引用源'
  const rawCache = '请求图片缓存清理失败：EACCES'
  const wire = {
    removed: 0,
    freedBytes: 0,
    failed: 0,
    skipped: `${rawRefs}；${rawCache}`,
    skipReasons: [
      { raw: rawRefs, text: { code: 'orphan-refs' as const } },
      { raw: rawCache, text: { code: 'orphan-cache' as const } },
    ],
  }
  const sentence = attachmentSkippedSentence(wire, t)
  expect(sentence).toContain(enData['failure.orphan-refs'])
  expect(sentence).toContain(enData['failure.orphan-cache'])
})

// 码表是「显示用的」不是「值形状」：老客户端 + 新服务端（或反过来）遇到没见过的码，
// 必须整份读数照收、那句话退回原文——否则下一个版本加一个码就等于整批回执判形失败。
it('未知的清理原因码不算值形状错误：读数照收，句子退回原文', () => {
  const wire = {
    removed: 1,
    freedBytes: 0,
    failed: 0,
    skipped: '未来的原因',
    skipReasons: [{ raw: '未来的原因', text: { code: 'future-code', params: { count: 1 } } }],
  }
  expect(ATTACHMENT_CLEANUP_SCHEMA.safeParse(wire).success).toBe(true)
  expect(attachmentSkippedSentence(wire, englishTranslate())).toContain('未来的原因')
})
