// 文案与 locale 服务（`src/client/core/copy.ts`）—— 不渲染任何组件，只钉那条接线契约。
//
// 这一层为什么值得单独测：它是**唯一一处"服务可选"的接线**。写错的表现不是报错，而是
// ①整套界面变成英文键名（`trash.title` 这种字面量直接上屏，宿主 `translate` 查不到就回键名），
// 或者 ②服务缺席时整个客户端条目 pending ⇒ 宿主启动自检致命失败（`web boot: N entry did not activate`）。
import { describe, expect, it, vi } from 'vitest'
import { createTranslate, splitOn, stepsText, zhTranslate, type Translate } from '../../../src/client/core/copy.js'
import type { ClientContextLike } from '../../../src/client/core/context.js'
import { must } from '../../support/fixture.js'

/** 假 locale 服务：`bind` 直接去 `register` 收到的那份字典里查，于是"两套语言都齐、查得出话"可测。 */
function fakeLocale() {
  const dicts = new Map<string, { zh: Record<string, string>; en: Record<string, string> }>()
  const register = vi.fn((ns: string, value: { zh: Record<string, string>; en: Record<string, string> }) => {
    dicts.set(ns, value)
    return () => {
      dicts.delete(ns)
    }
  })
  const bind = vi.fn((ns: string) => (key: string, params?: Record<string, string | number>) => {
    const template = dicts.get(ns)?.zh[key]
    if (template === undefined) return key
    return template.replace(/\{(\w+)\}/g, (match, name: string) =>
      params !== undefined && name in params ? String(params[name]) : match,
    )
  })
  return { register, bind, dicts }
}

function contextWith(service: unknown): ClientContextLike {
  return {
    slots: { inject: vi.fn(), register: vi.fn() },
    get: () => service,
    effect: (execute: () => unknown) => execute(),
  }
}

describe('文案接线', () => {
  it('服务在：注册字典挂进 effect，并交回宿主 bind 出来的 t', () => {
    const service = fakeLocale()
    const t = createTranslate(contextWith(service))

    expect(service.register).toHaveBeenCalledTimes(1)
    const [ns, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    // 命名空间必须带插件专属前缀（宿主的公共命名空间是 common / settings / sidebar 这些）。
    expect(ns).toBe('xrn1997-session-delete')
    // 宿主 register 的**对象形式要求两套内置语言都齐**：键集合必须逐字相同，缺一个就是运行期报错。
    expect(Object.keys(dicts.en).sort()).toEqual(Object.keys(dicts.zh).sort())
    expect(Object.keys(dicts.zh).length).toBeGreaterThan(30)
    // 宿主那条路给出来的是中文原话（不是键名）。
    expect(t('trash.title')).toBe('回收站')
    expect(t('trash.summary', { count: 3, size: '22KB' })).toBe('3 个会话 · 可释放 22KB')
  })

  it('服务在时英文也能出话（en 不是空壳）', () => {
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [ns, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    const en: Translate = (key, params) => {
      const template = must(dicts.en[key], `en 字典里的键 ${key}`)
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        params !== undefined && name in params ? String(params[name]) : match,
      )
    }
    expect(en('trash.title')).toBe('Trash')
    expect(en('trash.summary', { count: 3, size: '22KB' })).toBe('3 sessions · 22KB reclaimable')
    expect(en('detail.image.alt', { alt: 'shot' })).toBe('[Image · shot]')
    expect(en('detail.subagents.label')).toBe('Subagent sessions')
    expect(en('detail.subagents.note')).toBe('Restored or permanently deleted with this session')
    expect(en('detail.subagents.jump')).toBe('Expand and jump to subagent sessions')
    expect(en('detail.subagents.note')).not.toMatch(/[\u4e00-\u9fff（）]/)
    expect(en('menu.live')).not.toBe('menu.live')
    expect(ns).toBe('xrn1997-session-delete')
  })

  it('服务缺席（或老宿主没有 ctx.get）：退回内置 zh，不抛、不进 inject', () => {
    const withoutGet: ClientContextLike = {
      slots: { inject: vi.fn(), register: vi.fn() },
      effect: vi.fn(),
    }
    expect(createTranslate(withoutGet)('trash.title')).toBe('回收站')
    // 拿不到服务时**什么都不注册**（注册表里不该出现半个命名空间）。
    expect(withoutGet.effect).not.toHaveBeenCalled()

    const withNone = createTranslate(contextWith(undefined))
    expect(withNone).toBe(zhTranslate)
    expect(withNone('menu.delete')).toBe('移入回收站')
  })

  // 宿主 `ctx.get` 可以回 null（同一条读法见 main-view.ts）：只判 undefined 会让下一句
  // `service.register` 抛错，而它跑在所有槽位注册之前 ⇒ 整个插件从页面消失。
  it('服务回 null 也算缺席', () => {
    const ctx: ClientContextLike = {
      slots: { inject: vi.fn(), register: vi.fn() },
      get: () => null,
      effect: vi.fn(),
    }
    expect(createTranslate(ctx)).toBe(zhTranslate)
    expect(ctx.effect).not.toHaveBeenCalled()
  })

  it('locale 注册抛错 ⇒ 退回内置 zh，不把整个客户端条目拖下水', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const service = fakeLocale()
      service.register.mockImplementation(() => {
        throw new Error('locale namespace already has locale')
      })
      const ctx = contextWith(service)

      expect(createTranslate(ctx)('trash.title')).toBe('回收站')
      expect(service.bind).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('读服务本身抛错 ⇒ 同样降级，不往上抛', () => {
    const ctx: ClientContextLike = {
      slots: { inject: vi.fn(), register: vi.fn() },
      get: () => { throw new Error('boom') },
      effect: vi.fn(),
    }
    expect(createTranslate(ctx)).toBe(zhTranslate)
    expect(ctx.effect).not.toHaveBeenCalled()
  })

  it('注册是 effect（卸载即摘）：`register` 交回的 disposer 真进了框架', () => {
    const service = fakeLocale()
    const dispose = vi.fn()
    service.register.mockReturnValue(dispose)
    let disposer: unknown
    const ctx: ClientContextLike = {
      slots: { inject: vi.fn(), register: vi.fn() },
      get: () => service,
      effect: (execute: () => unknown) => {
        disposer = execute()
      },
    }
    createTranslate(ctx)
    // `register` 的返回值就是那句 disposer（官方契约），没挂进 effect 的话
    // HMR 重挂会撞 "locale namespace … already has locale …"。
    expect(disposer).toBe(dispose)
  })

  it('老宿主缺 effect：字典照常注册，只缺卸载撤销（告警一句，不整套退回 zh）', () => {
    const service = fakeLocale()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const ctx = {
        slots: { inject: vi.fn(), register: vi.fn() },
        get: () => service,
      } as unknown as ClientContextLike
      const t = createTranslate(ctx)
      expect(service.register).toHaveBeenCalledTimes(1)
      expect(t).not.toBe(zhTranslate)
      expect(t('trash.title')).toBe('回收站')
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('effect 在执行回调前抛错：不调用 register 并退回内置中文', () => {
    const service = fakeLocale()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const ctx: ClientContextLike = {
        slots: { inject: vi.fn(), register: vi.fn() },
        get: () => service,
        effect: () => { throw new Error('scope disposed') },
      }
      expect(createTranslate(ctx)).toBe(zhTranslate)
      expect(service.register).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('effect 执行回调后抛错：立刻调用 unregister 清理字典，不残留撞名', () => {
    const service = fakeLocale()
    const dispose = vi.fn()
    service.register.mockReturnValue(dispose)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const ctx: ClientContextLike = {
        slots: { inject: vi.fn(), register: vi.fn() },
        get: () => service,
        effect: (execute: () => unknown) => {
          execute()
          throw new Error('effect rejected')
        },
      }
      expect(createTranslate(ctx)).toBe(zhTranslate)
      expect(service.register).toHaveBeenCalledTimes(1)
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('缺 effect 且 bind 抛错：立刻调用 unregister 清理字典', () => {
    const service = fakeLocale()
    const dispose = vi.fn()
    service.register.mockReturnValue(dispose)
    service.bind.mockImplementation(() => { throw new Error('bind failed') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const ctx = {
        slots: { inject: vi.fn(), register: vi.fn() },
        get: () => service,
      } as unknown as ClientContextLike
      expect(createTranslate(ctx)).toBe(zhTranslate)
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  it('effect 成功接管后 bind 抛错：退回内置中文且不额外调 dispose（避免卸载时重复清理）', () => {
    const service = fakeLocale()
    const dispose = vi.fn()
    service.register.mockReturnValue(dispose)
    service.bind.mockImplementation(() => { throw new Error('bind failed') })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const ctx: ClientContextLike = {
        slots: { inject: vi.fn(), register: vi.fn() },
        get: () => service,
        effect: (execute: () => unknown) => execute(),
      }
      expect(createTranslate(ctx)).toBe(zhTranslate)
      expect(service.register).toHaveBeenCalledTimes(1)
      expect(dispose).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })
})

// 附件视图与“只清 .dsh 副本”那两句：zh 是真源，en 必须逐键镜像（键集合由类型盯住，
// 这里再钉“两套都出话、en 不带中文”，免得镜像值被填成键名或原文照抄）。
describe('附件相关文案', () => {
  const ATTACHMENT_KEYS = [
    'detail.attachment.file',
    'detail.attachment.preview',
    'detail.attachment.alt',
    'detail.attachment.open',
    'detail.attachment.unavailable',
    'detail.attachment.save',
    'detail.attachment.saving',
    'detail.attachment.saveFailed',
    'trash.attachments.failed',
    'trash.attachments.skipped',
    'trash.attachments.skippedPartial',
    'trash.attachments.alsoFailed',
    'trash.confirm.body',
    'trash.orphans.body',
    'trash.orphans.cacheNote',
  ] as const

  it('zh 给出附件视图文案，确认句写明只清 .dsh 副本、原图不动', () => {
    expect(zhTranslate('detail.attachment.file')).toBe('文件')
    expect(zhTranslate('detail.attachment.preview')).toBe('附件预览')
    expect(zhTranslate('detail.attachment.alt')).toBe('附件图片')
    expect(zhTranslate('detail.attachment.open', { name: 'shot.png' })).toBe('打开图片「shot.png」')
    expect(zhTranslate('detail.attachment.unavailable')).toBe('附件不可用')
    expect(zhTranslate('detail.attachment.save')).toBe('另存为')
    expect(zhTranslate('detail.attachment.saving')).toBe('保存中…')
    expect(zhTranslate('detail.attachment.saveFailed', { message: '盘上忙' })).toBe('保存失败：盘上忙')
    expect(zhTranslate('trash.attachments.failed', { count: 2 })).toBe('已删除会话，但 2 个附件未能清理')
    expect(zhTranslate('trash.attachments.skipped', { reason: '日志读不出' })).toBe('附件未清理：日志读不出')
    // 部分清掉的那一档不能冒充"整轮没清"：`skipped` 是"没敢清的那部分"，已清掉几件要一起说出来。
    expect(zhTranslate('trash.attachments.skippedPartial', { reason: '剩余引用源读不出', removed: 4 })).toBe(
      '部分附件未清理：剩余引用源读不出（已清理 4 个）',
    )
    // skipped 与 failed 同时出现时，失败件数追加在句尾；前缀自带分隔符，拼接处不留空。
    expect(zhTranslate('trash.attachments.alsoFailed', { count: 2 })).toBe('；另有 2 个附件删除失败')
    expect(zhTranslate('trash.confirm.body', { strong: '之后没有任何副本可以恢复' })).toContain('原图不受影响')
    expect(zhTranslate('trash.confirm.body', { strong: '之后没有任何副本可以恢复' })).toContain('投影缓存记录也会一并清理')
    expect(zhTranslate('trash.orphans.body')).toContain('原图不受影响')
    expect(zhTranslate('trash.orphans.body')).toContain('投影缓存记录')
    // 清理不是"一定清"：剩余引用源读不出时跳过附件，但会话目录照删。
    expect(zhTranslate('trash.orphans.body')).toContain('剩余引用源读不出')
    expect(zhTranslate('trash.orphans.body')).toContain('会话目录仍会删除')
    expect(zhTranslate('trash.orphans.cacheNote')).toContain('投影缓存记录')
    expect(zhTranslate('trash.orphans.cacheNote')).toContain('剩余引用源读不出')
    expect(zhTranslate('trash.orphans.cacheNote')).toContain('会话目录仍会删除')
  })

  it('en 逐键镜像：不是键名、不带中文，占位符插得进去', () => {
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    const en: Translate = (key, params) => {
      const template = must(dicts.en[key], `en 字典里的键 ${key}`)
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        params !== undefined && name in params ? String(params[name]) : match,
      )
    }

    expect(Object.keys(dicts.en).sort()).toEqual(Object.keys(dicts.zh).sort())
    for (const key of ATTACHMENT_KEYS) {
      expect(dicts.en[key], key).toBeDefined()
      expect(dicts.en[key], key).not.toBe(key)
      expect(dicts.en[key], key).not.toMatch(/[\u4e00-\u9fff]/)
    }
    expect(en('detail.attachment.open', { name: 'shot.png' })).toBe('Open image “shot.png”')
    expect(en('trash.attachments.failed', { count: 2 })).toBe(
      'Sessions were deleted, but 2 attachments could not be cleaned',
    )
    expect(en('trash.attachments.skippedPartial', { reason: 'source unreadable', removed: 4 })).toBe(
      'Some attachments were not cleaned: source unreadable (4 cleaned)',
    )
    expect(en('trash.attachments.alsoFailed', { count: 2 })).toBe('; also 2 attachment deletions failed')
    expect(en('trash.confirm.body', { strong: 'no copy remains to restore it' })).toContain(
      'your original files are untouched',
    )
    expect(en('trash.confirm.body', { strong: 'no copy remains to restore it' })).toContain(
      'projection-cache records are cleaned up too',
    )
    expect(en('trash.orphans.body')).toContain('your original files are untouched')
    expect(en('trash.orphans.body')).toContain('projection-cache records')
    expect(en('trash.orphans.body')).toContain('remaining reference source cannot be read')
    expect(en('trash.orphans.body')).toContain('session directories are still deleted')
    // 这句是状语从句，不能写成「cleaned along」那种未完成句；同时必须把「这些会话自己的缓存」说清。
    expect(en('trash.orphans.cacheNote')).toBe(
      'Session-exclusive image attachment copies inside .dsh and these sessions’ own projection-cache records are cleaned as well; other sessions’ caches are untouched. If a remaining reference source cannot be read, attachment cleanup is skipped for that run (session directories are still deleted).',
    )
    expect(dicts.en['trash.orphans.cacheNote']).not.toMatch(/cleaned along/)
  })
})

// 维护卡（插件设置页）：两张段的状态 / 检查 / 确认 / 清理回执。zh 是真源，en 逐键镜像；
// 这里同时钉「确认句写明只清 .dsh 副本」那条用户可见事实，免得两种语言各漂各的。
describe('维护卡文案', () => {
  const MAINTENANCE_KEYS = [
    'maintenance.title',
    'maintenance.orphans.title',
    'maintenance.orphans.hint',
    'maintenance.attachments.title',
    'maintenance.attachments.hint',
    'maintenance.scan',
    'maintenance.scanning',
    'maintenance.cleaning',
    'maintenance.checkFailed',
    'maintenance.notScanned',
    'maintenance.none',
    'maintenance.orphans.count',
    'maintenance.attachments.count',
    'maintenance.attachments.scanFailed',
    'maintenance.attachments.cleaned',
    'maintenance.attachments.cleanFailed',
    'maintenance.attachments.cleanError',
    'maintenance.attachments.confirm',
    'maintenance.attachments.body',
    'maintenance.attachments.clean',
  ] as const

  it('zh 给出维护卡的状态档与附件确认句', () => {
    expect(zhTranslate('maintenance.title')).toBe('维护')
    expect(zhTranslate('maintenance.orphans.title')).toBe('孤儿会话')
    expect(zhTranslate('maintenance.attachments.title')).toBe('孤儿附件')
    expect(zhTranslate('maintenance.scan')).toBe('检查')
    expect(zhTranslate('maintenance.scanning')).toBe('检查中…')
    // 「清理中」与「检查中」是两档：清点/删除在飞时状态行不许说假话。
    expect(zhTranslate('maintenance.cleaning')).toBe('清理中…')
    // 检查/清理失败时状态行必须能说「检查失败」，不能回落到「尚未检查」。
    expect(zhTranslate('maintenance.checkFailed')).toBe('检查失败')
    expect(zhTranslate('maintenance.notScanned')).toBe('尚未检查')
    expect(zhTranslate('maintenance.none')).toBe('没有发现')
    expect(zhTranslate('maintenance.attachments.count', { count: 106 })).toBe('106 个')
    expect(zhTranslate('maintenance.attachments.scanFailed', { message: '引用源读不出' })).toBe(
      '检查失败：引用源读不出',
    )
    // 清理顶层失败给本地化前缀，不把服务端原文裸着上屏。
    expect(zhTranslate('maintenance.attachments.cleanError', { message: '盘上忙' })).toBe(
      '附件清理失败：盘上忙',
    )
    expect(zhTranslate('maintenance.attachments.cleaned', { count: 106, size: '27.8MB' })).toBe(
      '已清理 106 个（27.8MB）',
    )
    expect(zhTranslate('maintenance.attachments.confirm', { count: 106 })).toBe('查看并清理 106 个孤儿附件？')
    // 用户点「清理这些附件」之前必须看得到这三条边界。
    expect(zhTranslate('maintenance.attachments.body')).toBe(
      '只清理 .dsh 内无引用的图片副本；源文件不受影响；共享引用保留。',
    )
    expect(zhTranslate('maintenance.attachments.previewHint')).toBe('点图片可放大；关闭这个框不会删除任何东西。')
    expect(zhTranslate('maintenance.attachments.clean')).toBe('清理这些附件')
  })

  it('en 逐键镜像：不是键名、不带中文，确认句同样写明原文件与共享引用', () => {
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    const en: Translate = (key, params) => {
      const template = must(dicts.en[key], `en 字典里的键 ${key}`)
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        params !== undefined && name in params ? String(params[name]) : match,
      )
    }

    expect(Object.keys(dicts.en).sort()).toEqual(Object.keys(dicts.zh).sort())
    for (const key of MAINTENANCE_KEYS) {
      expect(dicts.en[key], key).toBeDefined()
      expect(dicts.en[key], key).not.toBe(key)
      expect(dicts.en[key], key).not.toMatch(/[\u4e00-\u9fff]/)
    }
    expect(en('maintenance.title')).toBe('Maintenance')
    expect(en('maintenance.notScanned')).toBe('Not checked yet')
    expect(en('maintenance.cleaning')).toBe('Cleaning…')
    expect(en('maintenance.checkFailed')).toBe('Check failed')
    // 量词不能省：状态行只有裸数字时英文读不出「几条 / 几条记录」（zh 的「个 / 条」同理）。
    // 仓内没有复数框架，用 `item(s)` / `record(s)` 覆盖单复数（`1 items` 是用户可见的语法错误）。
    expect(en('maintenance.orphans.count', { count: 1 })).toBe('1 item(s)')
    expect(en('maintenance.orphans.count', { count: 3 })).toBe('3 item(s)')
    expect(en('maintenance.attachments.count', { count: 106 })).toBe('106 item(s)')
    expect(en('maintenance.projection.count', { count: 1 })).toBe('1 record(s)')
    expect(en('maintenance.projection.count', { count: 3 })).toBe('3 record(s)')
    expect(en('maintenance.attachments.cleanError', { message: 'disk busy' })).toBe(
      'Attachment cleanup failed: disk busy',
    )
    expect(en('maintenance.attachments.body')).toContain('.dsh')
    expect(en('maintenance.attachments.body')).toContain('source files are untouched')
    expect(en('maintenance.attachments.body')).toContain('shared references are kept')
    expect(en('maintenance.attachments.cleaned', { count: 106, size: '27.8MB' })).toBe(
      'Cleaned 106 (27.8MB)',
    )
  })
})

// 撤销横幅的批量失败摘要（issue #8 第 5 条）：条数 + 各条原因；zh 是真源、en 逐键镜像。
describe('撤销横幅 · 批量失败摘要', () => {
  it('undo.failedBatch 两套都出话：占位符插得进去、en 不是键名也不带中文', () => {
    expect(zhTranslate('undo.failedBatch', { n: 3, reasons: '会话正在运行 · 项目目录不在' })).toBe(
      '3 条会话未能撤销：会话正在运行 · 项目目录不在',
    )
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [ns, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    expect(dicts.en['undo.failedBatch'], ns).toBeDefined()
    expect(dicts.en['undo.failedBatch']).not.toBe('undo.failedBatch')
    expect(dicts.en['undo.failedBatch']).not.toMatch(/[\u4e00-\u9fff]/)
  })
})

describe('工作步骤计数', () => {
  it('英文单数用另一条键：n=1 是 "1 step"，不是 "1 steps"；中文两条同形', () => {
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    const en: Translate = (key, params) => {
      const template = must(dicts.en[key], `en 字典里的键 ${key}`)
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        params !== undefined && name in params ? String(params[name]) : match,
      )
    }

    expect(stepsText(1, en)).toBe('1 step')
    expect(stepsText(2, en)).toBe('2 steps')
    expect(stepsText(1, zhTranslate)).toBe('1 步')
    expect(stepsText(3, zhTranslate)).toBe('3 步')
  })
})

describe('splitOn（整句一个键，按内嵌段切开渲染）', () => {
  it('按内嵌的那一段切开，前后原样', () => {
    expect(splitOn('这会移除文件，之后不可恢复。', '之后不可恢复')).toEqual([
      '这会移除文件，',
      '之后不可恢复',
      '。',
    ])
  })

  it('找不到内嵌段时整句进第一段（不静默丢字）', () => {
    expect(splitOn('整句话', '不在里面')).toEqual(['整句话', '', ''])
  })
})

describe('归档档文案键', () => {
  it('archive.* 与 undo.movedArchived 在 zh/en 双份镜像里都出话（键集由 Record<CopyKey, string> 编译闸盯住）', () => {
    expect(zhTranslate('archive.tab')).toBe('归档')
    expect(zhTranslate('archive.summary', { count: 3, size: '1 KB' })).toBe('3 个已归档会话 · 合计 1 KB')
    expect(zhTranslate('archive.detail.status')).toBe('已归档')
    expect(zhTranslate('undo.movedArchived', { title: '会话' }))
      .toBe('会话 已移入回收站；撤销后回到「归档」')
    expect(zhTranslate('undo.partialFailure', { n: 2, reasons: '会话正在运行' }))
      .toBe('2 条未能移入回收站：会话正在运行')
  })
})

// 写入进度行与忙碌面（进度面）的文案：动作 / 步骤 / 计数 / 秒数 / 排队 / 兜底各归自己的键，
// 进度行只做拼接。键集由 `Record<CopyKey, string>` 编译闸盯住，这里钉两种语言都真出话。
describe('写入进度文案键', () => {
  const PROGRESS_KEYS = [
    'progress.action.delete', 'progress.action.restore', 'progress.action.purge',
    'progress.action.unarchive', 'progress.action.orphanClean', 'progress.action.empty',
    'progress.step.checking', 'progress.step.measuring', 'progress.step.moving',
    'progress.step.ledger', 'progress.step.deleting', 'progress.step.attachments',
    'progress.step.finishing',
    'progress.count', 'progress.elapsed', 'progress.queued', 'progress.working',
  ] as const

  it('zh：动作句带「正在」（进度行与忙碌按钮共用同一枚键），步骤是进行态短语', () => {
    expect(zhTranslate('progress.action.delete')).toBe('正在移入回收站')
    expect(zhTranslate('progress.action.restore')).toBe('正在恢复')
    expect(zhTranslate('progress.action.purge')).toBe('正在彻底删除')
    expect(zhTranslate('progress.action.unarchive')).toBe('正在解除归档')
    expect(zhTranslate('progress.action.orphanClean')).toBe('正在清理孤儿会话')
    expect(zhTranslate('progress.action.empty')).toBe('正在清空回收站')
    expect(zhTranslate('progress.step.checking')).toBe('检查中')
    expect(zhTranslate('progress.step.ledger')).toBe('记账中')
    expect(zhTranslate('progress.step.attachments')).toBe('清理附件中')
    expect(zhTranslate('progress.count', { done: 2, total: 5 })).toBe('2/5')
    expect(zhTranslate('progress.elapsed', { s: 3 })).toBe('已用 3 秒')
    // 认领不上只说排队中：别人的 k/N 一个字都不上屏（假进度是反目标）。
    expect(zhTranslate('progress.queued')).toBe('排队中：另一写入进行中…')
    // 不在 /progress 覆盖面的确认框（附件 / 投影清理）只有这句兜底忙碌文案。
    expect(zhTranslate('progress.working')).toBe('正在处理…')
  })

  it('en 逐键镜像：不是键名、不带中文，占位符插得进去', () => {
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    const en: Translate = (key, params) => {
      const template = must(dicts.en[key], `en 字典里的键 ${key}`)
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        params !== undefined && name in params ? String(params[name]) : match,
      )
    }
    expect(Object.keys(dicts.en).sort()).toEqual(Object.keys(dicts.zh).sort())
    for (const key of PROGRESS_KEYS) {
      expect(dicts.en[key], key).toBeDefined()
      expect(dicts.en[key], key).not.toBe(key)
      expect(dicts.en[key], key).not.toMatch(/[\u4e00-\u9fff]/)
    }
    expect(en('progress.count', { done: 1, total: 2 })).toBe('1/2')
    expect(en('progress.elapsed', { s: 3 })).toBe('3s elapsed')
    expect(en('progress.queued')).toContain('Queued')
    expect(en('progress.working')).toContain('…')
  })
})

describe('拖放删除文案键', () => {
  const DROP_KEYS = ['drop.refuseLive', 'drop.release', 'drop.deleting'] as const

  it('zh 与 en 逐键镜像：不是键名、en 不带中文', () => {
    expect(zhTranslate('drop.refuseLive')).toBe('运行中的会话不能移入回收站')
    expect(zhTranslate('drop.release')).toBe('松手移入回收站')
    expect(zhTranslate('drop.deleting')).toBe('正在移入回收站…')

    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    for (const key of DROP_KEYS) {
      expect(dicts.en[key], key).toBeDefined()
      expect(dicts.en[key], key).not.toBe(key)
      expect(dicts.en[key], key).not.toMatch(/[\u4e00-\u9fff]/)
    }
    expect(dicts.en['drop.refuseLive']).toBe('A running session cannot be moved to the trash')
    expect(dicts.en['drop.release']).toBe('Release to move to trash')
    expect(dicts.en['drop.deleting']).toBe('Moving to trash…')
  })
})

describe('检索与详情跳转文案键', () => {
  const SEARCH_KEYS = [
    'search.placeholder',
    'search.clear',
    'search.summary',
    'search.titleSection',
    'search.bodySection',
    'search.tag.title',
    'search.tag.child',
    'search.hit.count',
    'search.loading',
    'search.results.label',
    'search.scanning',
    'search.loadMore',
    'search.skipped',
    'search.skipped.withReasons',
    'search.skipped.unreadable',
    'search.skipped.tooLarge',
    'search.empty.title',
    'search.empty.hint',
    'search.failed',
    'search.listNotReady',
    'search.preview.position',
    'search.preview.prev',
    'search.preview.next',
    'search.preview.openDetail',
    'search.preview.fromChild',
    'search.preview.truncated',
    'search.preview.restore',
    'search.preview.unarchive',
    'search.preview.moveToTrash',
    'search.preview.purge',
    'search.preview.roleUser',
    'search.preview.roleAssistant',
    'toast.close',
    'detail.jump.missing',
  ] as const

  it('en 逐键镜像：不是键名、不带中文或中文括号，占位符插得进去', () => {
    const service = fakeLocale()
    createTranslate(contextWith(service))
    const [, dicts] = service.register.mock.calls[0] as [
      string,
      { zh: Record<string, string>; en: Record<string, string> },
    ]
    const en: Translate = (key, params) => {
      const template = must(dicts.en[key], `en 字典里的键 ${key}`)
      return template.replace(/\{(\w+)\}/g, (match, name: string) =>
        params !== undefined && name in params ? String(params[name]) : match,
      )
    }

    expect(Object.keys(dicts.en).sort()).toEqual(Object.keys(dicts.zh).sort())
    for (const key of SEARCH_KEYS) {
      expect(dicts.en[key], key).toBeDefined()
      expect(dicts.en[key], key).not.toBe(key)
      expect(dicts.en[key], key).not.toMatch(/[\u4e00-\u9fff（）]/)
    }
    expect(zhTranslate('search.skipped.withReasons', { count: 2, reasons: '读不出日志 1 · 日志太大 1' })).toBe(
      '2 个会话未参与检索（读不出日志 1 · 日志太大 1）',
    )
    expect(en('search.skipped.withReasons', { count: 2, reasons: 'log unreadable 1 · log too large 1' })).toBe(
      '2 sessions were not searched (log unreadable 1 · log too large 1)',
    )
    // 提示条右侧另挂「加载更早」按钮，文案内不重复按钮文本。
    expect(zhTranslate('detail.jump.missing')).toBe('命中在更早一页')
    expect(en('detail.jump.missing')).toBe('Match is on an earlier page')
  })
})
