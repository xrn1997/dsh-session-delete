/**
 * 多语言数据门：判的是字典的**内容**（键齐不齐、占位符对不对、有没有中文漏进外语、有没有整句照抄英文）。
 *
 * 接线（字典文件 ↔ `COPY_LOCALES` ↔ 注册表）不在这里：那件事要 import `copy.ts` 才认得出，住
 * `tests/client/lib/copy-data.test.ts`。这里只读 JSON 文件。
 *
 * 为什么「照抄英文」要判：宿主按活跃语言取字典、缺键才回退 en；一份整段复制的 ja 字典在页面上
 * **看着像已翻译**，实际全是英文——这种退化没有任何运行期症状，只能靠门拦。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check as it, expect, group as describe, report } from './lib/check.ts'
import { ROOT } from './lib/repo.ts'

type Dict = Readonly<Record<string, string>>

const DICT_DIR = join(ROOT, 'src/client/lib')
const META_DIR = join(ROOT, 'locale')
const SOURCE = 'zh'
const FILE_PATTERN = /^copy-data\.(.+)\.json$/u
const PLACEHOLDER = /\{(\w+)\}/gu
const ZERO_WIDTH = /[\u200B\uFEFF]/u
/** 日语不用的简体专用字：写进日语字典说明中文原文整段漏进去了。 */
const SIMPLIFIED_ONLY = /[这说们什么为时间问题请谢让选删读写错误后过进还开关对]/u
const HAN = /[\u3400-\u9fff\uF900-\uFAFF]/u
const LATIN_WORD = /[A-Za-z]{4,}/u

/**
 * 与英文同形**属正常**的键：同形词（`Subagent`、`Status`、`Options`、`Standard`）与纯格式串
 * （`{done}/{total}`、`{project} · {count} · {size}`）。其余键照抄英文就是没翻。
 */
const SHARED_FORM: ReadonlySet<string> = new Set([
  'archive.detail.statusLabel',
  'archive.row.subagent',
  'config.title',
  'config.unit.bytes',
  'detail.block.args',
  'detail.image',
  'detail.image.alt',
  'detail.rail.position',
  'detail.role.assistant',
  'detail.viewMode.compact',
  'detail.viewMode.standard',
  'list.group.count',
  'maintenance.filter.groupRow',
  'maintenance.filter.tag.subagent',
  'maintenance.title',
  'progress.count',
  'search.preview.roleAssistant',
  'search.tag.child',
  'toast.region',
  'trash.orphans.group',
])

function readJson(path: string): Dict {
  // BOM 不进 JSON.parse 的视野：这里先看一眼原文，别让「文件开头多了一颗 BOM」悄悄过关。
  const raw = readFileSync(path, 'utf8')
  if (raw.startsWith('\uFEFF')) throw new Error(`${path} 以 BOM 开头`)
  return JSON.parse(raw) as Dict
}

const DICTS = new Map<string, Dict>()
for (const name of readdirSync(DICT_DIR)) {
  const locale = FILE_PATTERN.exec(name)?.[1]
  if (locale === undefined) continue
  DICTS.set(locale, readJson(join(DICT_DIR, name)))
}

const source = DICTS.get(SOURCE)
if (source === undefined) throw new Error(`没有 ${SOURCE} 真源字典`)
const english = DICTS.get('en')
if (english === undefined) throw new Error('没有 en 基线字典')
/** 复数形态键的后缀：基础键管「其余类别」，`.one` 只管单数。 */
const ONE_SUFFIX = '.one'
const baseKeyOf = (key: string): string => (key.endsWith(ONE_SUFFIX) ? key.slice(0, -ONE_SUFFIX.length) : key)
/** `.one` 只有**基础键也存在**时才是复数形态：`trash.confirm.one` 是「单条确认」的真键，不是复数。 */
const isPluralForm = (key: string, dict: Dict): boolean =>
  key.endsWith(ONE_SUFFIX) && Object.hasOwn(dict, baseKeyOf(key))
/** 真源里没有 `.one`（zh 的复数类别只有 other），所以基础键一律以 zh 的键为准。 */
const KEYS = Object.keys(source)
  .filter((key) => !isPluralForm(key, source))
  .sort()
/** 复数驱动参数表（与被测字典同目录；运行时也读这一份）。 */
const PLURAL_PARAMS = JSON.parse(readFileSync(join(DICT_DIR, 'plural-params.json'), 'utf8')) as Record<string, string>

/** 这门语言在 n=1 时是否真的用「单数」类别（zh / ja 不用）。 */
function needsSingular(locale: string): boolean {
  try {
    return new Intl.PluralRules(locale).select(1) === 'one'
  } catch {
    return false
  }
}

/** 只报前几条：一份坏字典动辄几百条，全量刷屏反而看不见根因。 */
function preview(items: readonly string[]): string {
  return items.slice(0, 6).join('；') + (items.length > 6 ? `…（共 ${items.length} 条）` : '')
}

function placeholders(template: string): readonly string[] {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((match) => match[1] ?? ''))].sort()
}

/**
 * 术语表里**单形**概念 → 字典键：这些键必须逐字等于该语言在 `docs/i18n.md` 表格里的 canonical 词
 * （大小写不敏感）。词表只有一个家：文档；这里只负责对账，不抄第二份译文。
 */
const GLOSSARY_KEYS: Readonly<Record<string, string>> = {
  回收站: 'trash.title',
  移入回收站: 'menu.delete',
  恢复: 'trash.row.restore',
  归档: 'archive.tab',
  投影缓存: 'maintenance.projection.title',
}

/** Markdown 表格一行 → 单元格：只去掉两端竖线带出来的空片，**中间的空格必须留在原位**——
 *  过滤空串会让后面每一列都往前挤一位，术语对账就从「核对」变成「错位比对」。 */
function cellsOf(line: string): string[] {
  const cells = line.split('|').map((cell) => cell.trim())
  if (cells[0] === '') cells.shift()
  if (cells[cells.length - 1] === '') cells.pop()
  return cells
}

/** 解析 `docs/i18n.md` 的术语表：概念 → { 语言 → 词 }。列顺序由表头决定。 */
function readGlossary(): ReadonlyMap<string, Readonly<Record<string, string>>> {
  const rows = new Map<string, Record<string, string>>()
  const lines = readFileSync(join(ROOT, 'docs/i18n.md'), 'utf8').split('\n')
  const header = lines.find((line) => /^\|\s*概念\s*\|/u.test(line))
  if (header === undefined) throw new Error('docs/i18n.md 里找不到术语表表头')
  const locales = cellsOf(header).slice(1)
  for (const line of lines) {
    if (!line.startsWith('|')) continue
    const cells = cellsOf(line)
    const concept = cells[0]
    if (concept === undefined || concept === '概念' || !/^[^\s-]/u.test(concept)) continue
    const row: Record<string, string> = {}
    for (const [index, locale] of locales.entries()) row[locale] = cells[index + 1] ?? ''
    rows.set(concept, row)
  }
  return rows
}

const GLOSSARY = readGlossary()

describe('界面字典', () => {
  it('每种语言的键集合与 zh 真源一致', () => {
    const problems: string[] = []
    for (const [locale, dict] of DICTS) {
      if (locale === SOURCE) continue
      const keys = Object.keys(dict)
        .filter((key) => !isPluralForm(key, dict))
        .sort()
      const missing = KEYS.filter((key) => !keys.includes(key))
      const extra = keys.filter((key) => !KEYS.includes(key))
      if (missing.length > 0) problems.push(`${locale} 缺键：${preview(missing)}`)
      if (extra.length > 0) problems.push(`${locale} 多键：${preview(extra)}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('复数形态齐备：单数语言必须有 `.one`，占位符与驱动参数对得上', () => {
    const problems: string[] = []
    for (const [key, param] of Object.entries(PLURAL_PARAMS)) {
      if (!KEYS.includes(key)) {
        problems.push(`plural-params 指了不存在的键：${key}`)
        continue
      }
      for (const [locale, dict] of DICTS) {
        const base = dict[key]
        const one = dict[`${key}${ONE_SUFFIX}`]
        if (base === undefined) continue
        if (!placeholders(base).includes(param)) {
          problems.push(`${locale} 的 ${key} 模板没有驱动参数 {${param}}`)
        }
        if (one === undefined) {
          if (needsSingular(locale)) problems.push(`${locale} 缺 ${key}${ONE_SUFFIX}`)
          continue
        }
        if (placeholders(one).join(',') !== placeholders(base).join(',')) {
          problems.push(`${locale} 的 ${key}${ONE_SUFFIX} 占位符与基础键不一致`)
        }
      }
    }
    // 有 `.one` 却没在 `plural-params` 登记，运行时永远不会选到它。
    for (const [locale, dict] of DICTS) {
      for (const key of Object.keys(dict)) {
        if (!isPluralForm(key, dict)) continue
        if (PLURAL_PARAMS[baseKeyOf(key)] === undefined) problems.push(`${locale} 有未登记的复数键 ${key}`)
      }
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('同一个键的占位符集合跨语言一致', () => {
    const problems: string[] = []
    for (const [locale, dict] of DICTS) {
      if (locale === SOURCE) continue
      const bad: string[] = []
      for (const key of KEYS) {
        const want = placeholders(source[key] ?? '').join(',')
        const got = placeholders(dict[key] ?? '').join(',')
        if (want !== got) bad.push(`${key}（zh[${want}] → [${got}]）`)
      }
      if (bad.length > 0) problems.push(`${locale}：${preview(bad)}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('文案里没有零宽空格与 BOM（宿主 check:i18n 的同一条口径）', () => {
    const problems: string[] = []
    for (const [locale, dict] of DICTS) {
      const bad: string[] = []
      for (const [key, text] of Object.entries(dict)) {
        if (ZERO_WIDTH.test(text)) bad.push(key)
      }
      if (bad.length > 0) problems.push(`${locale}：${preview(bad)} 含零宽字符`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('外语字典里没有中文（日语按简体专用字判）', () => {
    const problems: string[] = []
    for (const [locale, dict] of DICTS) {
      if (locale === SOURCE) continue
      const leak = locale === 'ja' ? SIMPLIFIED_ONLY : HAN
      const bad: string[] = []
      for (const [key, text] of Object.entries(dict)) {
        if (leak.test(text)) bad.push(`${key}（${text}）`)
      }
      if (bad.length > 0) problems.push(`${locale}：${preview(bad)}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('没有整句照抄英文（同形词与纯格式串除外）', () => {
    const problems: string[] = []
    for (const [locale, dict] of DICTS) {
      if (locale === SOURCE || locale === 'en') continue
      const bad: string[] = []
      for (const key of KEYS) {
        if (SHARED_FORM.has(key)) continue
        const value = dict[key] ?? ''
        if (value === (english[key] ?? '') && LATIN_WORD.test(value)) {
          bad.push(`${key}（${value}）`)
        }
      }
      if (bad.length > 0) problems.push(`${locale}：${preview(bad)}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('没有把键名当译文（值 === 键）', () => {
    const problems: string[] = []
    for (const [locale, dict] of DICTS) {
      const bad = Object.entries(dict)
        .filter(([key, text]) => text === key)
        .map(([key]) => key)
      if (bad.length > 0) problems.push(`${locale}：${preview(bad)}`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })

  it('术语表里的 canonical 词与字典一致（`docs/i18n.md` 是唯一词表）', () => {
    const problems: string[] = []
    for (const [concept, key] of Object.entries(GLOSSARY_KEYS)) {
      const row = GLOSSARY.get(concept)
      if (row === undefined) {
        problems.push(`术语表里没有「${concept}」这一行`)
        continue
      }
      for (const [locale, dict] of DICTS) {
        const want = row[locale]
        if (want === undefined || want.includes(' / ')) continue
        const got = dict[key] ?? ''
        if (got.toLowerCase() !== want.toLowerCase()) {
          problems.push(`${locale} 的 ${key} 是「${got}」，术语表要求「${want}」`)
        }
      }
    }
    expect(problems, problems.join('\n')).toEqual([])
  })
})

describe('插件元数据（locale/*.json）', () => {
  it('locale/ 的语言文件与字典一一对应（多一份少一份都红）', () => {
    const files = readdirSync(META_DIR)
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort()
    expect(files, `locale/ 与 copy-data.* 语言集合不一致：${files.join(', ')}`).toEqual([...DICTS.keys()].sort())
  })

  it('每种语言的标题与描述非空，且外语里没有中文', () => {
    const problems: string[] = []
    for (const locale of DICTS.keys()) {
      const path = join(META_DIR, `${locale}.json`)
      let meta: { meta?: { title?: unknown; description?: unknown } }
      try {
        meta = JSON.parse(readFileSync(path, 'utf8')) as typeof meta
      } catch {
        problems.push(`${locale} 没有可读的 locale/${locale}.json`)
        continue
      }
      const title = typeof meta.meta?.title === 'string' ? meta.meta.title : ''
      const description = typeof meta.meta?.description === 'string' ? meta.meta.description : ''
      if (title.trim() === '') problems.push(`${locale} 的 meta.title 是空的`)
      if (description.trim() === '') problems.push(`${locale} 的 meta.description 是空的`)
      if (locale === SOURCE) continue
      const leak = locale === 'ja' ? SIMPLIFIED_ONLY : HAN
      if (leak.test(title) || leak.test(description)) problems.push(`${locale} 的元数据里含中文`)
    }
    expect(problems, problems.join('\n')).toEqual([])
  })
})

// 判据本身也要有正控：正则写歪了，「真仓零违例」就只是它什么都没匹配上。
describe('门的自检', () => {
  it('外语漏中文 / 整句照抄英文的判据真的会命中', () => {
    expect(HAN.test('删除')).toBe(true)
    expect(SIMPLIFIED_ONLY.test('删除')).toBe(true)
    expect(SIMPLIFIED_ONLY.test('削除')).toBe(false)
    expect(LATIN_WORD.test('Delete this session')).toBe(true)
    expect(LATIN_WORD.test('{n}')).toBe(false)
  })

  it('表格中间的空单元格不许把后面的语言列挤错位', () => {
    expect(cellsOf('| 回收站 |  | trash | ゴミ箱 |')).toEqual(['回收站', '', 'trash', 'ゴミ箱'])
    expect(cellsOf('| 回收站 | papelera |')).toEqual(['回收站', 'papelera'])
  })
})

report('check:i18n')
