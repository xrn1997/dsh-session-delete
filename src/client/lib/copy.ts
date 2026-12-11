/**
 * 界面文案与宿主 locale 服务的接入。字典数据住 `copy-data.zh.json` / `copy-data.en.json`（zh 是完整真源，
 * en 逐键镜像，改文案不必动这个 module）；locale 服务经 `ctx.get('locale')` 可选读，
 * 缺席退回内置 zh（不 inject 语言服务：缺席比挂起安全）。面板行名传 thunk，语言切换时宿主重读。
 * 渠道错误原文（`receipt.ts` 的 missing-id / 幂等空值、`remote.ts` 的取数通道错误）是协议诊断，固定中文，不入本字典。
 */
import zhData from './copy-data.zh.json'
import enData from './copy-data.en.json'
import { relativeTime, type RelativeTimeUnit } from './format.js'
import type { ClientContextLike } from './context.js'

const COPY_NS = 'xrn1997-session-delete'

/** zh 是真源；`en` 必须逐键齐全（宿主的对象形式注册会整体校验）。 */
const ZH = { ...zhData }

export type CopyKey = keyof typeof ZH

/** en 与 `ZH` 逐键镜像（`Record<CopyKey, string>` 盯住）；单位词与宿主 en 的 `relativeTime` 写法对齐
 *  （宿主 en 的桶就是 `5min` / `3h` / `2d` / `4mo` / `1y`）。 */
const EN: Record<CopyKey, string> = { ...enData }

export type CopyParams = Readonly<Record<string, string | number>>
export type Translate = (key: CopyKey, params?: CopyParams) => string

/** 与宿主 `translate` 同一条替换规则（`{name}`，参数缺席时原样留下占位符）。 */
function interpolate(template: string, params?: CopyParams): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}

/** 服务缺席时的缺省字典；也是组件 prop 的缺省值（表达"这次没有 locale 服务"，不是忘了传）。 */
export const zhTranslate: Translate = (key, params) => interpolate(ZH[key], params)

/** 宿主 locale 服务的窄镜像（只声明本插件用到的两个方法 + 一次强转；不装宿主类型包）。 */
interface LocaleServiceLike {
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): () => void
  bind(ns: string): (key: string, params?: CopyParams) => string
}

/** 探测宿主 locale 服务：缺席 / `ctx.get` 抛错都回 `undefined`，不往上抛。 */
function detectLocaleService(ctx: ClientContextLike): LocaleServiceLike | undefined {
  try {
    const found = ctx.get?.('locale')
    return found == null ? undefined : (found as LocaleServiceLike)
  } catch {
    return undefined
  }
}

/**
 * 注册字典并交回本插件的 `t`；服务不在时返回 `zhTranslate`（不抛、不 pending）。
 *
 * **空值判据同时认 `undefined` 与 `null`**：宿主 `ctx.get` 可以回 null，只判 undefined 会让 `service.register`
 * 抛错——而本函数跑在任何槽位注册之前，抛出去等于整个客户端条目从页面消失。注册 / 绑定失败同样退回 zh。
 * `register` 返回的 disposer 是官方契约（同一命名空间同一语言只能注册一次），随插件卸载摘除归 `effect`；
 * 缺那一格时注册照旧、只缺撤销——重挂撞名是缺 `effect` 的受约束代价（见 `context.ts` 头注的可缺性表）。
 */
export function createTranslate(ctx: ClientContextLike): Translate {
  const service = detectLocaleService(ctx)
  if (service === undefined) return zhTranslate
  let unregister: (() => void) | undefined
  let ownedByEffect = false
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => {
        unregister = service.register(COPY_NS, { zh: ZH, en: EN })
        return unregister
      }, 'session-delete: copy dictionaries')
      ownedByEffect = true
    } else {
      unregister = service.register(COPY_NS, { zh: ZH, en: EN })
      console.warn('[dsh-session-delete] 宿主没有 ctx.effect：字典已注册，但无法随插件卸载撤销')
    }
    const bound = service.bind(COPY_NS)
    return (key, params) => bound(key, params)
  } catch (error) {
    if (!ownedByEffect && typeof unregister === 'function') {
      try {
        unregister()
      } catch {
        /* 清理失败不覆盖原异常 */
      }
    }
    console.warn('[dsh-session-delete] locale 服务不可用，退回内置中文：', error)
    return zhTranslate
  }
}

/**
 * `MarkdownBody` memo comparator 的**语言探针**：借一句固定键的译文当「当前语言」的读数（窄镜像不暴露
 * 当前语言，只能从 `t` 的输出读）。必须在**渲染时**现算：comparator 里现调会让 prev/next 都取到新值、
 * 换语言就漏了。也必须是词的读数而不是 `t` 的身份：宿主 `t` 身份稳定，换语言后同一个 `t` 吐另一套词。
 *
 * **失效模式**：借的那句若两种语言译成同一字面，探针分不出换语言（memo 恒等、旧语言滞留）；由
 * `tests/client/features/detail/markdown.test.tsx` 的换语言用例兜住，换借句或改那句译文时先看它红不红。
 */
export function localeProbe(t: Translate): string {
  return t('common.close')
}

/**
 * 把一句话里内嵌的那一段拆出来（调用面用 `<b>` 包中间那段）。不留成「前 / 中 / 后」三个键：那等于把
 * 中英语序各钉一次，拼起来未必成立；整句一个键 + 一个占位符，语序归语言自己。
 */
export function splitOn(sentence: string, inner: string): [string, string, string] {
  const at = sentence.indexOf(inner)
  if (at < 0) return [sentence, '', '']
  return [sentence.slice(0, at), inner, sentence.slice(at + inner.length)]
}

/** 绝对时间那句串：清单行 `title`、确认框 meta、详情三处要同一个写法，各写一遍迟早漂成两种样子。 */
export function absoluteText(at: number): string {
  return new Date(at).toLocaleString()
}

/** 单位词的键：`relativeTime` 只交回桶与量，措辞留字典；清单行与详情共用这一张表。 */
const UNIT_KEY: Record<Exclude<RelativeTimeUnit, 'now'>, CopyKey> = {
  minutes: 'trash.unit.minutes',
  hours: 'trash.unit.hours',
  days: 'trash.unit.days',
  months: 'trash.unit.months',
  years: 'trash.unit.years',
}

export function unitWord(unit: RelativeTimeUnit, t: Translate): string {
  return unit === 'now' ? t('common.justNow') : t(UNIT_KEY[unit])
}

/** 「工作步骤 N 步」：英文 n=1 要单数、中文两条同形；选哪条键只住这里，调用方只报数。 */
export function stepsText(n: number, t: Translate): string {
  return t(n === 1 ? 'detail.process.step' : 'detail.process.steps', { n })
}

/** 相对时间的最小刻度是分钟：把「现在」落到分钟桶，行读数才不会每帧换引用（行是 memo 的）。 */
export function minuteBucket(now: number = Date.now()): number {
  return Math.floor(now / 60_000) * 60_000
}

/** 「7分钟前」这类**不带谓语**的相对短语；`now` 桶不套模板——"刚刚前"不是话。 */
export function agoText(at: number, now: number, t: Translate): string {
  const { unit, n } = relativeTime(at, now)
  return unit === 'now' ? t('common.justNow') : t('common.ago', { n, unit: unitWord(unit, t) })
}
