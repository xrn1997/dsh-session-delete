// 文案与 locale 服务（`src/client/lib/copy.ts`）—— 不渲染任何组件，只钉那条接线契约。
//
// 这一层为什么值得单独测：它是**唯一一处"服务可选"的接线**。写错的表现不是报错，而是
// ①整套界面变成英文键名（`trash.title` 这种字面量直接上屏，宿主 `translate` 查不到就回键名），
// 或者 ②服务缺席时整个客户端条目 pending ⇒ 宿主启动自检致命失败（`web boot: N entry did not activate`）。
import { describe, expect, it, vi } from 'vitest'
import { createTranslate, zhTranslate } from '../../../src/client/lib/copy.js'
import type { ClientContextLike } from '../../../src/client/lib/context.js'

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
    expect(Object.keys(dicts.zh).length).toBeGreaterThan(0)
    // 宿主那条路与内置 zh 查到同一句话，且不是回退键名；只钉接线，不钉文案本身。
    expect(t('trash.title')).toBe(zhTranslate('trash.title'))
    expect(t('trash.title')).not.toBe('trash.title')
    expect(t('trash.summary', { count: 3, size: '22KB' })).toBe(
      zhTranslate('trash.summary', { count: 3, size: '22KB' }),
    )
  })

  it('服务缺席（或老宿主没有 ctx.get）：退回内置 zh，不抛、不进 inject', () => {
    const withoutGet: ClientContextLike = {
      slots: { inject: vi.fn(), register: vi.fn() },
      effect: vi.fn(),
    }
    expect(createTranslate(withoutGet)('trash.title')).toBe(zhTranslate('trash.title'))
    // 拿不到服务时**什么都不注册**（注册表里不该出现半个命名空间）。
    expect(withoutGet.effect).not.toHaveBeenCalled()

    const withNone = createTranslate(contextWith(undefined))
    expect(withNone).toBe(zhTranslate)
    expect(withNone('menu.delete')).toBe(zhTranslate('menu.delete'))
  })

  // 宿主 `ctx.get` 可以回 null（同一条读法见 main-view.ts）：只判 undefined 会让下一句
  // `service.register` 抛错，而它跑在所有槽位注册之前 ⇒ 整个插件从页面消失。

  it('locale 注册抛错 ⇒ 退回内置 zh，不把整个客户端条目拖下水', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const service = fakeLocale()
      service.register.mockImplementation(() => {
        throw new Error('locale namespace already has locale')
      })
      const ctx = contextWith(service)

      expect(createTranslate(ctx)('trash.title')).toBe(zhTranslate('trash.title'))
      expect(service.bind).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })
})

// 附件视图与“只清 .dsh 副本”那两句：zh 是真源，en 必须逐键镜像（键集合由类型盯住，
// 这里再钉“两套都出话、en 不带中文”，免得镜像值被填成键名或原文照抄）。

// 维护卡（插件设置页）：两张段的状态 / 检查 / 确认 / 清理回执。zh 是真源，en 逐键镜像；
// 这里同时钉「确认句写明只清 .dsh 副本」那条用户可见事实，免得两种语言各漂各的。

// 撤销横幅的批量失败摘要（issue #8 第 5 条）：条数 + 各条原因；zh 是真源、en 逐键镜像。

// 写入进度行与忙碌面（进度面）的文案：动作 / 步骤 / 计数 / 秒数 / 排队 / 兜底各归自己的键，
// 进度行只做拼接。键集由 `Record<CopyKey, string>` 编译闸盯住，这里钉两种语言都真出话。
