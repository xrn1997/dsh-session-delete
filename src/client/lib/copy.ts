/**
 * 界面文案与宿主 locale 服务的接入。字典数据住同目录的 `copy-data.<locale>.json`（zh 是完整真源，
 * 其余语言逐键镜像，改文案不必动这个 module；加一种语言 = 加一份 JSON + 在 `DICTS` 登记一行）；locale 服务经 `ctx.get('locale')` 可选读，
 * 缺席退回内置 zh（不 inject 语言服务：缺席比挂起安全）。面板行名传 thunk，语言切换时宿主重读。
 * 失败文案走另一族键 `failure.*`：服务端与通道诊断只过「码 + 参数」，句子由 `lib/failure.ts` 从这里取（ADR-0107）。
 */
import zhData from './copy-data.zh.json'
import enData from './copy-data.en.json'
import jaData from './copy-data.ja.json'
import esData from './copy-data.es.json'
import frData from './copy-data.fr.json'
import deData from './copy-data.de.json'
import ptData from './copy-data.pt.json'
import ruData from './copy-data.ru.json'
import pluralParams from './plural-params.json'
import { activeLocale, formatDateTime, formatNumber, relativeTime, type RelativeTimeUnit } from './format.js'
import type { ClientContextLike } from './context.js'

const COPY_NS = 'xrn1997-session-delete'

/** zh 是真源；`en` 必须逐键齐全（宿主的对象形式注册会整体校验）。 */
const ZH = { ...zhData }

export type CopyKey = keyof typeof ZH

/** en 与 `ZH` 逐键镜像（`Record<CopyKey, string>` 盯住）；单位词与宿主 en 的 `relativeTime` 写法对齐
 *  （宿主 en 的桶就是 `5min` / `3h` / `2d` / `4mo` / `1y`）。 */
const EN: Record<CopyKey, string> = { ...enData }

/** ja 同 `en` 一样逐键镜像；宿主 en 的桶就是 `5min` / `3h` / `2d` / `4mo` / `1y`。 */
const JA: Record<CopyKey, string> = { ...jaData }

const ES: Record<CopyKey, string> = { ...esData }
const FR: Record<CopyKey, string> = { ...frData }
const DE: Record<CopyKey, string> = { ...deData }
const PT: Record<CopyKey, string> = { ...ptData }
const RU: Record<CopyKey, string> = { ...ruData }

/** 已交出的语言 → 字典。**加一种语言只改这里加一行 + 一份 JSON**：宿主的 locale 服务按活跃语言取字典，
 *  缺某个键就沿回退链落到 en（所以少翻几个键不会炸，只是那句仍显示英文）。zh / en 是基线，不能少。 */
const DICTS: Readonly<Record<string, Record<CopyKey, string>>> = {
  zh: ZH,
  en: EN,
  ja: JA,
  es: ES,
  fr: FR,
  de: DE,
  pt: PT,
  ru: RU,
}

/** 本插件已翻译的语言 id（宿主语言 id 原样，如 `zh` / `en` / `ja`）。 */
export const COPY_LOCALES: readonly string[] = Object.keys(DICTS)

export type CopyParams = Readonly<Record<string, string | number>>
export type Translate = (key: CopyKey, params?: CopyParams) => string

/** 与宿主 `translate` 同一条替换规则（`{name}`，参数缺席时原样留下占位符）。 */
function interpolate(template: string, params?: CopyParams): string {
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}

/**
 * 数字参数按活跃语言分组后再交给插值：宿主 `translate` 只做 `String(params[name])`，数字原样就上了屏。
 * 字符串参数（id / 路径 / 尺寸文本）不动。
 */
function localizeParams(params?: CopyParams): CopyParams | undefined {
  if (params === undefined) return undefined
  let changed = false
  const out: Record<string, string | number> = {}
  for (const [name, value] of Object.entries(params)) {
    if (typeof value === 'number') {
      out[name] = formatNumber(value)
      changed = true
    } else {
      out[name] = value
    }
  }
  return changed ? out : params
}

/**
 * 复数形态由哪个参数驱动：键 → 参数名。表住 `plural-params.json`（门与运行时共用同一份），
 * 不靠运行时猜「第一个数字」——`{count}` 与 `{removed}` 同框的句子猜不出哪个是主计数。
 */
const PLURAL_PARAM: Readonly<Record<string, string>> = pluralParams

/** 数字的复数类别：语言取自 `<html lang>`（宿主切语言时同步写），`Intl` 缺席按 `other`。 */
const PLURAL_RULES = new Map<string, Intl.PluralRules>()

function pluralCategory(value: number): string {
  const locale = activeLocale()
  let rules = PLURAL_RULES.get(locale)
  if (rules === undefined) {
    try {
      rules = new Intl.PluralRules(locale)
    } catch {
      return 'other'
    }
    PLURAL_RULES.set(locale, rules)
  }
  try {
    return rules.select(value)
  } catch {
    return 'other'
  }
}

/** 这一句该走 `.one` 形态就回那个键；其余类别（含 zh / ja 的 `other`）落回基础键。 */
function pluralKey(key: string, params?: CopyParams): string | undefined {
  const param = PLURAL_PARAM[key]
  if (param === undefined || params === undefined) return undefined
  const value = params[param]
  return typeof value === 'number' && pluralCategory(value) === 'one' ? `${key}.one` : undefined
}

/** 服务缺席时的缺省字典；也是组件 prop 的缺省值（表达"这次没有 locale 服务"，不是忘了传）。 */
export const zhTranslate: Translate = (key, params) => {
  const localized = localizeParams(params)
  const one = pluralKey(key, params)
  if (one !== undefined) {
    const variant = (ZH as Readonly<Record<string, string | undefined>>)[one]
    if (variant !== undefined) return interpolate(variant, localized)
  }
  const template = (ZH as Readonly<Record<string, string | undefined>>)[key]
  return template === undefined ? key : interpolate(template, localized)
}

/** 宿主 locale 服务的窄镜像（只声明本插件用到的两个方法 + 一次强转；不装宿主类型包）。 */
interface LocaleServiceLike {
  register(ns: string, dicts: Readonly<Record<string, Record<string, string>>>): () => void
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
        unregister = service.register(COPY_NS, DICTS)
        return unregister
      }, 'session-delete: copy dictionaries')
      ownedByEffect = true
    } else {
      unregister = service.register(COPY_NS, DICTS)
      console.warn('[dsh-session-delete] 宿主没有 ctx.effect：字典已注册，但无法随插件卸载撤销')
    }
    const bound = service.bind(COPY_NS)
    return (key, params) => {
      const localized = localizeParams(params)
      const one = pluralKey(key, params)
      if (one !== undefined) {
        // 宿主查不到就原样回键名：这一条正好当「没有单数形态」的判据。
        const variant = bound(one, localized)
        if (variant !== one) return variant
      }
      return bound(key, localized)
    }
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
  return formatDateTime(at)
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
