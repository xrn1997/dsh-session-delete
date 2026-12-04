/**
 * **文档门（三件套之一）**：文档与代码注释里点名的仓内路径必须真实存在，已废的文档称呼不再出现，
 * 指路的 `§N` 必须点名一个还活着的家，ADR 的编号、索引、状态与锚点各只有一份形态。
 *
 * 为什么用它：本仓的不变量是「一条事实只住一个家」，而文档里到处是指向那个家的路径与小节号。
 * 模块改名、符号搬家、路由判据换文件时，代码与测试会跟着红，**文档不会**——它只会留下一个
 * 指不到东西的名字，而下一个 agent 恰好只读文档。所以这条门是确定性的、可重跑的。
 *
 * 三条配套判据各管一段，别合并：
 * - `tests/context-terms.test.ts`：`CONTEXT.md` 点名的符号能不能现查得到；
 * - `tests/comment-altitude.test.ts`：代码注释是不是在抄代码；
 * - 本文件：**文档与代码注释**的路径与引用形态、职责边界、文档分层与 ADR 形状，以及投影对账——
 *   兼容性事实（窗口 / 已测代次 / 徽章与 alt）、可调项名单、`docs/ui-spec.md` §1 的段名与动作枚举、
 *   README 的安装命令与数据路径、撤销停留秒数、截图清单、场景份数、浏览器半目录表（与层清单对账）。
 *
 * 两类例外要写明理由再进白名单：留在 ADR 里的「当时」坐标，与看着像路径其实不是路径的串。
 * 白名单不是「改不动就跳过」——那种条目应当改文档。死名没有豁免。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { APPLY_ACTION_TABLE } from '../src/api/route-table.js'
import { DEFAULT_CONFIG } from '../src/config.js'
import { APPLY_ACTIONS } from '../src/shared/apply-actions.js'
import { OFFICIAL_SESSION_DELETE_API_PREFIX, ROUTES, TRASH_DIR_NAME } from '../src/shared/wire.js'
import { CLIENT_DIRS, CLIENT_DIR_ORDER } from './support/client-layers.js'
import { collectFiles } from './support/corpus.js'
import { anchorOwnershipProblems, clauses, docCorpus as docFilesCorpus } from './support/doc-anchors.js'
import { pick } from './support/fixture.js'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')

/** 报错信息里用相对路径，别把这台机器的绝对路径打进测试输出。 */
function rel(file: string): string {
  return file.slice(ROOT.length + 1).replace(/\\/g, '/')
}

/** 生成快照与构建产物不是判据的家；这些目录一律不进语料。 */
const SKIP_DIRS = ['node_modules', 'lib', '.git', '.qoder']

/**
 * 被测的是手写的那几份 + 代码注释；生成的 `.qoder/repowiki` 不在内。
 * 自排除：本文件正文引用着被禁的称呼与历史文件名，扫自己必然自红；`tests/comment-altitude.test.ts`
 * 对自身扫描也另有排除（合成样品故意含抄写形）。自排除不是白名单。
 */
const targets = [
  join(ROOT, 'AGENTS.md'),
  join(ROOT, 'CONTEXT.md'),
  join(ROOT, 'README.md'),
  join(ROOT, 'CONTRIBUTING.md'),
  join(ROOT, 'CHANGELOG.md'),
  ...collectFiles(join(ROOT, 'docs'), /\.(md|ts|tsx|css)$/, SKIP_DIRS),
  ...collectFiles(join(ROOT, 'src'), /\.(md|ts|tsx|css)$/, SKIP_DIRS),
  ...collectFiles(join(ROOT, 'tests'), /\.(md|ts|tsx|css)$/, SKIP_DIRS),
].filter((f) => f !== join(ROOT, 'tests', 'docs-liveness.test.ts'))

/** 一次读进来，下面几道门共用这份语料。 */
const corpus = targets.map((file) => ({
  file,
  lines: readFileSync(file, 'utf8').split(/\r?\n/),
}))

/** 手写文档（根文档 + docs/**）；结构门只看这些，src/tests 的注释不参与。 */
const rootDocs = new Set([
  join(ROOT, 'AGENTS.md'),
  join(ROOT, 'CONTEXT.md'),
  join(ROOT, 'README.md'),
  join(ROOT, 'CONTRIBUTING.md'),
  join(ROOT, 'CHANGELOG.md'),
])
const docsRoot = join(ROOT, 'docs') + sep
const isDoc = (file: string): boolean => rootDocs.has(file) || file.startsWith(docsRoot)
const docCorpus = corpus.filter(({ file }) => isDoc(file))

function eachLine(visit: (file: string, line: string, index: number) => void): void {
  for (const { file, lines } of corpus) lines.forEach((line, index) => visit(file, line, index))
}

/** 指向仓内文件的相对路径：`src/…`、`tests/…`、`docs/…`、`locale/…`。 */
const PATH_REF = /(?:^|[^A-Za-z0-9_./~-])(src|tests|docs|locale|\.github)\/([A-Za-z0-9_\-./]*)/g
/** 反引号里带目录的裸相对路径：`trash/entry.ts` 省掉 `src/` 的写法，先按仓根、再按 `src/` 解析。 */
const BACKTICK_REL = /`([A-Za-z0-9_-]+\/[A-Za-z0-9_./-]*\.(?:ts|tsx|js|mjs|cjs|json|md|yml|yaml))`/g

/** 看着像路径、其实不是路径，或故意保留的历史名。每条都要有理由。 */
const ALLOWED: Record<string, string> = {
  'src/verbs/apply.ts': 'ADR-0001 的「当时」表：那一格写的就是改名前的位置，同行已注明改名到 batch.ts',
  'tests/docs.test.ts': 'ADR-0010 / ADR-0011 的「当时」坐标：当时文档门叫 tests/docs.test.ts，已被 ADR-0024 拆成三件套；旧 ADR 正文保留，不改写历史',
  'src/verbs/purge-trash.ts': 'ADR-0001 / ADR-0003 / ADR-0005 的历史面（「当时」表与背景问题表）：purge 的 glue 已被清册作用域（src/verbs/trash-scope.ts）吸收，旧 ADR 正文保留，不改写历史',
  'src/api/request-trust.ts': 'ADR-0009 / ADR-0022 / ADR-0023 的历史坐标与 ADR-0033 的删除记录：旧前缀 + 请求栅栏已随单通道改造删除，旧 ADR 正文保留，不改写历史',
  'src/ports/connection-port.ts': 'ADR-0022 / ADR-0023 的历史坐标与 ADR-0033 的删除记录：connection 端口已随单通道改造删除，旧 ADR 正文保留，不改写历史',
  'tests/request-trust.test.ts': 'ADR-0022 / ADR-0023 的历史坐标：请求栅栏测试已随 ADR-0033 的单通道改造删除，旧 ADR 正文保留，不改写历史',
}

/** 已废的称呼：批次号、已改名的开发手册、以及它们的「复核候选」编号——都没有可查的坐标了。 */
const DEAD_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/docs\/developing\.md/, '开发手册统一为 docs/development.md'],
  [/现状稿/, '现状住 `docs/architecture.md`；「现状稿」这个名字已废'],
  [/第\s*[0-9一二三四五六七八九十百零Nn]+\s*批/, '批次号没有可查的坐标；引用历史写日期，有 commit 就带上，要指裁决就指 ADR 篇号'],
  [/设计稿\s*§|稿\s*§/, '「设计稿 §N」指向已删的批次日志；改指还活着的家'],
  [/复核候选|候选\s*[0-9一二三四五六七八九十百零]+/, '候选编号随批次日志一起删了；要指裁决就指 ADR 篇号，要指判据就指文件或测试'],
  [/`docs\/adr\/\d{4}/, 'ADR 互引统一写 `ADR-NNNN`；文件路径只写 `docs/adr/` 或 `docs/adr/README.md`'],
  [/\.superpowers\/[A-Za-z0-9_-]+\/?[A-Za-z0-9_.-]*\.(?:md|json|ts|tsx|js|cjs|mjs|html|css)/, '本机过程产物不是可回查的出处'],
]

/** 每个 `§N` 指路必须点名一个还活着的家（本节内部则写「本文 §N」）。 */
const SECTION_REF = /§\s*\d/
const SECTION_ANCHORS = ['docs/architecture.md', 'architecture.md', 'docs/ui-spec.md', 'ui-spec.md', 'ui-spec', 'docs/AGENTS.md', '本文']
/** 行号引用：`file.ext:123` 会随任何一次编辑漂移，要指实现就指符号锚。 */
const LINE_REF = /\b[A-Za-z0-9_./-]+\.(?:ts|tsx|js|mjs|cjs|json|md|ya?ml|css):[0-9]+\b/g
const lineRefs = (text: string): string[] => [...text.matchAll(LINE_REF)].map((match) => match[0])

/** ADR 编号只许追加：重号与断号都是「有人抄不到那一页」。 */
function adrNumbering(nums: number[]): string[] {
  const sorted = [...nums].sort((a, b) => a - b)
  const dupes = sorted.filter((n, i) => i > 0 && sorted[i - 1] === n)
  const gaps: string[] = []
  for (let n = pick(sorted, 0); n <= pick(sorted, sorted.length - 1); n++) if (!sorted.includes(n)) gaps.push(String(n))
  return [...(dupes.length > 0 ? [`重号：${[...new Set(dupes)].join(', ')}`] : []), ...gaps.map((n) => `断号：${n}`)]
}

interface CompatibilityManifest {
  engines: { dsh: string }
  xrn1997: { dshReleases: Record<string, string> }
}

function normalize(raw: string): string {
  // 中文句读与括号会紧跟在路径后面：剥掉尾部噪声
  return raw.replace(/[.,;:!?)\]}、。，；：）】」]+$/u, '')
}

function read(relPath: string): string {
  return readFileSync(join(ROOT, relPath), 'utf8')
}

/** 中文数字（一～九十九，含「十」「两」）与阿拉伯数字 → 数值；认不出回 undefined。多处计数投影共用一份解析。 */
const CN_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function countWord(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw)
  const single = CN_DIGIT[raw]
  if (single !== undefined) return single
  const match = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(raw)
  if (match === null) return undefined
  const tens = match[1] === undefined ? 1 : CN_DIGIT[match[1]]
  const ones = match[2] === undefined ? 0 : CN_DIGIT[match[2]]
  return tens === undefined || ones === undefined ? undefined : tens * 10 + ones
}

function pathExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function stripFencedCode(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gm, '')
}

function slugify(text: string): string {
  return text
    .trim()
    .replace(/<[^>]+>/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    // GitHub 口径：一个空格换一个连字符，不折叠。「TXT / EPUB」去掉斜杠后是两个空格 → 两个连字符。
    .replace(/\s/g, '-')
    .replace(/^-+|-+$/g, '')
}

function headingSlugs(markdown: string): Set<string> {
  const seen = new Map<string, number>()
  const slugs = new Set<string>()
  for (const line of stripFencedCode(markdown).split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)
    if (match === null) continue
    const base = slugify(pick(match, 1))
    const count = seen.get(base) ?? 0
    slugs.add(count === 0 ? base : `${base}-${count}`)
    seen.set(base, count + 1)
  }
  return slugs
}

function linkTargets(markdown: string): string[] {
  return [...stripFencedCode(markdown).matchAll(/\]\(([^)]+)\)/g)]
    .map((match) => pick(pick(match, 1).split(/\s+/), 0))
    // `java["ajax"]("…")` 这类代码片段长得像链接；目标以引号开头的一律不算。
    .filter((target) => !/^["'“”‘’]/.test(target))
}

function decodeAnchor(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function brokenLinks(file: string, markdown: string): string[] {
  const broken: string[] = []
  const ownSlugs = headingSlugs(markdown)
  for (const target of linkTargets(markdown)) {
    if (/^(?:https?:|mailto:|tel:)/i.test(target)) continue
    if (target.startsWith('<')) continue
    const [rawPath = '', ...rawAnchor] = target.split('#')
    const anchor = rawAnchor.join('#')
    const path = pick(rawPath.split('?'), 0)
    if (path === '') {
      if (anchor !== '' && !ownSlugs.has(decodeAnchor(anchor))) broken.push(`${rel(file)} → #${anchor}`)
      continue
    }
    const resolved = resolve(dirname(file), decodeAnchor(path))
    if (!pathExists(resolved)) {
      broken.push(`${rel(file)} → ${target}`)
      continue
    }
    if (anchor !== '' && resolved.endsWith('.md')) {
      const targetSlugs = headingSlugs(readFileSync(resolved, 'utf8'))
      if (!targetSlugs.has(decodeAnchor(anchor))) broken.push(`${rel(file)} → ${target}`)
    }
  }
  return broken
}

/** 文档里实际存在的编号小节（`## 1. ...` / `## 2.3 ...`）。 */
function numberedSections(relPath: string): Set<string> {
  const sections = new Set<string>()
  for (const line of read(relPath).split(/\r?\n/)) {
    const match = /^#{1,4}\s+(\d+(?:\.\d+)*)\.?\s/.exec(line)
    if (match) sections.add(pick(match, 1))
  }
  return sections
}

type SectionHome = 'arch' | 'ui' | 'agents'

/** 有编号小节的那三份文档：`§N` 只可能指到其中之一。 */
const HOME_NAME: Record<SectionHome, string> = {
  arch: 'docs/architecture.md',
  ui: 'docs/ui-spec.md',
  agents: 'docs/AGENTS.md',
}
const SECTIONS: Record<SectionHome, Set<string>> = {
  arch: numberedSections(HOME_NAME.arch),
  ui: numberedSections(HOME_NAME.ui),
  agents: numberedSections(HOME_NAME.agents),
}
/** 点名家的 token：全前缀、裸文件名、以及短名 `ui-spec` 都归一到同一家（短名会出现在 README 里）。 */
const HOME_TOKEN = /(docs\/AGENTS\.md|docs\/(?:architecture|ui-spec)\.md|(?<![\w/.-])(?:architecture|ui-spec)\.md|(?<![\w/.-])ui-spec(?![\w.-])|本文)/g
const homeOfToken = (token: string): SectionHome | undefined => (
  token === '本文' ? undefined // 自指由 HOME_OF_SELF 按文档定，见 sectionOwnership
    : token.includes('AGENTS') ? 'agents'
      : token.includes('architecture') ? 'arch'
        : 'ui'
)
/** 「本文」是谁的自指就归谁：只有**有编号小节**的那三份文档能自指；别的文档写「本文 §N」没有可查的
 *  编号表（由「`本文` 只许出现在自家文档」那条报红）。 */
const HOME_OF_SELF: Record<string, SectionHome> = {
  [HOME_NAME.arch]: 'arch',
  [HOME_NAME.ui]: 'ui',
  [HOME_NAME.agents]: 'agents',
}

/** 行内每个 `§N` 归给在它**之前**最近点到的家：一行同时点两份文档时也各归各家。 */
function sectionOwnership(line: string, relFile: string): Array<{ num: string; home: SectionHome }> {
  const homes: Array<{ at: number; home: SectionHome }> = []
  for (const m of line.matchAll(HOME_TOKEN)) {
    const home = m[0] === '本文' ? HOME_OF_SELF[relFile] : homeOfToken(m[0])
    if (home !== undefined) homes.push({ at: m.index, home })
  }
  const out: Array<{ num: string; home: SectionHome }> = []
  for (const m of line.matchAll(/§\s*(\d+(?:\.\d+)*)/g)) {
    const owner = homes.filter((h) => h.at < m.index).at(-1)
    if (owner) out.push({ num: pick(m, 1), home: owner.home })
  }
  return out
}

function exists(path: string): boolean {
  const candidates = [
    path,
    // 代码注释里的 ESM 请求带 `.js`，源文件是 `.ts` / `.tsx`
    path.replace(/\.js$/, '.ts'),
    path.replace(/\.js$/, '.tsx'),
    path.replace(/\.ts$/, '.tsx'),
  ]
  return candidates.some((c) => {
    try {
      const s = statSync(join(ROOT, c))
      return s.isFile() || s.isDirectory()
    } catch {
      return false
    }
  })
}

describe('文档门 · 指名的仓内路径必须存在', () => {
  it('文档与代码注释里点名的 src/tests/docs/locale 路径都指得到东西', () => {
    const broken: string[] = []
    eachLine((file, line, i) => {
      for (const m of line.matchAll(PATH_REF)) {
        const raw = normalize(`${m[1]}/${m[2]}`)
        if (raw.includes('*') || raw.includes('<')) continue
        // 目录引用（尾斜杠）也要验：被删掉的家同样该红
        const path = raw.endsWith('/') ? raw.slice(0, -1) : raw
        // 白名单只对手写文档生效：条目都是「旧 ADR 正文保留历史坐标」。代码注释里再提已删文件
        // 不该被它放行——否则注释里新长出的死链会跟着被白名单放过，门从此不响。
        if (isDoc(file) && path in ALLOWED) continue
        if (!exists(path)) broken.push(`${rel(file)}:${i + 1} → ${raw}`)
      }
    })
    expect(broken, `断链：\n${broken.join('\n')}`).toEqual([])
  })

  it('手写文档里反引号点名的裸路径也指得到东西', () => {
    const broken: string[] = []
    for (const { file, lines } of docCorpus) {
      for (const [i, line] of lines.entries()) {
        for (const m of line.matchAll(BACKTICK_REL)) {
          const p = pick(m, 1)
          if (/^(?:\.{0,2}\/|https?:)/.test(p) || p.includes('*') || p.includes('<')) continue
          // 带前缀的路径已由上一枚判据管；这里只收裸相对路径。
          if (/^(?:src|tests|docs|locale|node_modules)\//.test(p)) continue
          if (p in ALLOWED || `src/${p}` in ALLOWED) continue
          // 首段既不在仓根也不在 src/ 下 ⇒ 这是外部包的路径（如宿主包的 lib/client.js），不是本仓的。
          const first = pick(p.split('/'), 0)
          if (!exists(first) && !exists(`src/${first}`) && !exists(`tests/${first}`)) continue
          if (exists(p) || exists(`src/${p}`) || exists(`tests/${p}`)) continue
          broken.push(`${rel(file)}:${i + 1} → ${p}`)
        }
      }
    }
    expect(broken, `悬空路径：\n${broken.join('\n')}`).toEqual([])
  })

  it('白名单里没有已经不再出现的僵尸条目', () => {
    const seen = new Set<string>()
    for (const { lines } of docCorpus) {
      for (const line of lines) {
        for (const m of line.matchAll(PATH_REF)) {
          const raw = normalize(`${m[1]}/${m[2]}`)
          const path = raw.endsWith('/') ? raw.slice(0, -1) : raw
          if (path in ALLOWED) seen.add(path)
        }
      }
    }
    expect(Object.keys(ALLOWED).filter((key) => !seen.has(key)), '这些白名单条目已无对应引用，删掉它们').toEqual([])
  })
})

describe('文档门 · 引用形态纪律', () => {
  it('不许写行号（会随任何一次编辑漂移）', () => {
    const bad: string[] = []
    eachLine((file, line, i) => {
      for (const hit of lineRefs(line)) bad.push(`${rel(file)}:${i + 1} → ${hit}`)
    })
    expect(bad, `行号形态的引用（改指符号锚）：\n${bad.join('\n')}`).toEqual([])
  })

  it('判据认得出行号引用（正控）', () => {
    expect(lineRefs('判据住 src/trash/attachments.ts:42')).not.toEqual([])
    expect(lineRefs('判据住 src/trash/attachments.ts:7'), '一位数行号同样是行号').not.toEqual([])
    expect(lineRefs('判据住 src/trash/attachments.ts 与 `docs/ui-spec.md` §2')).toEqual([])
  })

  it('「现状稿」「第 N 批」「设计稿 §N」「复核候选」都不再出现', () => {
    const offenders: string[] = []
    eachLine((file, line, i) => {
      for (const [pattern, why] of DEAD_NAMES) {
        const hit = pattern.exec(line)
        if (hit) offenders.push(`${rel(file)}:${i + 1} → ${hit[0]}\n    ${why}`)
      }
    })
    expect(offenders, `还在这样称呼的：\n${offenders.join('\n')}`).toEqual([])
  })

  it('每个 `§N` 指路都点名一个还活着的家', () => {
    const offenders: string[] = []
    // 代码注释一样扫：注释里的 `§N` 同样是给下一个读者的指路，漂了没人红。
    eachLine((file, line, i) => {
      if (!SECTION_REF.test(line)) return
      if (SECTION_ANCHORS.some((anchor) => line.includes(anchor))) return
      offenders.push(`${rel(file)}:${i + 1} → ${line.trim()}`)
    })
    expect(
      offenders,
      '`§N` 单独出现指不到东西（小节号只在那一份文档里有序）。要指现状就写 `docs/architecture.md` §N，'
        + `要指判据就写文件。\n${offenders.join('\n')}`,
    ).toEqual([])
  })

  it('ADR 互引都写 `ADR-NNNN` 且那篇在册', () => {
    const numbers = new Set(
      readdirSync(join(ROOT, 'docs', 'adr'))
        .filter((name) => /^\d{4}-.+\.md$/.test(name))
        .map((name) => name.slice(0, 4)),
    )
    const bad: string[] = []
    eachLine((file, line, i) => {
      for (const m of line.matchAll(/ADR-(\d{4})/g)) {
        if (!numbers.has(pick(m, 1))) bad.push(`${rel(file)}:${i + 1} → ${m[0]}（不在册）`)
      }
    })
    expect(bad, `悬空的 ADR 互引：\n${bad.join('\n')}`).toEqual([])
  })
})

describe('文档门 · 职责边界', () => {
  // 只认小节标题（`##` 及更深）；H1 是篇名，篇名里提一句主题不算第二份。
  it('“唯一主人清单”标题只出现在 architecture.md', () => {
    const offenders = docCorpus
      .filter(({ file, lines }) => rel(file) !== 'docs/architecture.md'
        && lines.some((line) => /^#{2,4}\s.*唯一主人清单/.test(line)))
      .map(({ file }) => rel(file))
    expect(offenders, '主人清单只能有一份；CONTEXT 只定义词，不重复归属').toEqual([])
  })

  it('“界面规格”标题只出现在 docs/ui-spec.md', () => {
    const offenders = docCorpus
      .filter(({ file, lines }) => rel(file) !== 'docs/ui-spec.md'
        && lines.some((line) => /^#{2,4}\s.*界面规格/.test(line)))
      .map(({ file }) => rel(file))
    expect(offenders, '界面规格是一个独立文档；architecture 只留指针').toEqual([])
  })

  it('“文档规范”标题只出现在 docs/AGENTS.md', () => {
    const offenders = docCorpus
      .filter(({ file, lines }) => rel(file) !== 'docs/AGENTS.md'
        && lines.some((line) => /^#{2,4}\s.*文档规范/.test(line)))
      .map(({ file }) => rel(file))
    expect(offenders, '文档分层与生命周期只能有一份').toEqual([])
  })

  it('AGENTS.md 是入口，不是仓库手册', () => {
    const chars = Array.from(read('AGENTS.md')).length
    expect(chars, `AGENTS.md ${chars} 字符；超过 8,000 先搬迁或压缩，提额要写理由`).toBeLessThanOrEqual(8000)
  })

  it('`本文 §N` 只许出现在有编号小节的自家文档里', () => {
    // 「本文」没有可查的编号表：只有那三份文档能自指；别的文档写「本文 §N」等于指回自己却没有小节号。
    const offenders: string[] = []
    eachLine((file, line, i) => {
      if (!/本文\s*§\s*\d/.test(line)) return
      if (rel(file) in HOME_OF_SELF) return
      offenders.push(`${rel(file)}:${i + 1} → ${line.trim()}`)
    })
    expect(offenders, `这些文档用「本文 §N」自指但没有编号小节表：\n${offenders.join('\n')}`).toEqual([])
  })

  it('点名的小节号在目标文档里真的存在', () => {
    const offenders: string[] = []
    eachLine((file, line, i) => {
      for (const { num, home } of sectionOwnership(line, rel(file))) {
        if (!SECTIONS[home].has(num)) offenders.push(`${rel(file)}:${i + 1} → §${num}（${HOME_NAME[home]} 没有那一节）`)
      }
    })
    expect(offenders, '小节号只在那份文档里有序；搬家或重排后要同步指路').toEqual([])
  })

  it('节号按位置归属，搬走的节号认得出（正控）', () => {
    expect(sectionOwnership('本文 §3；配置面见 docs/ui-spec.md §5', 'docs/architecture.md').map((r) => `${r.home}:${r.num}`))
      .toEqual(['arch:3', 'ui:5'])
    expect(sectionOwnership('见 docs/architecture.md §4 与 §6', 'README.md').map((r) => r.num)).toEqual(['4', '6'])
    expect(sectionOwnership('写作规则见本文 §3', 'docs/AGENTS.md')).toEqual([{ num: '3', home: 'agents' }])
    expect(sectionOwnership('本文 §3', 'docs/development.md'), '别没有编号小节的文档写「本文」无表可查').toEqual([])
    const drifted = sectionOwnership('见 docs/ui-spec.md §99 与 docs/AGENTS.md §99', 'README.md')
      .filter((r) => !SECTIONS[r.home].has(r.num))
    expect(drifted.map((r) => `${r.home}:${r.num}`), '搬走的节号必须判红').toEqual(['ui:99', 'agents:99'])
  })
})

describe('文档门 · 文档分层与 ADR 形状', () => {
  it('文档标准存在，根 AGENTS 指向它', () => {
    expect(existsSync(join(ROOT, 'docs', 'AGENTS.md')), '文档分层与生命周期应住 docs/AGENTS.md').toBe(true)
    expect(read('AGENTS.md')).toContain('docs/AGENTS.md')
  })

  it('核心文档在场', () => {
    // docs/agents/* 按 ADR-0024 整层算核心文件：目录里新增一份就自动入列，不用回来改这份清单。
    const agentDocs = readdirSync(join(ROOT, 'docs', 'agents'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => `docs/agents/${name}`)
    const required = [
      'AGENTS.md',
      'README.md',
      'CONTEXT.md',
      'CONTRIBUTING.md',
      'CHANGELOG.md',
      'docs/AGENTS.md',
      'docs/architecture.md',
      'docs/ui-spec.md',
      'docs/development.md',
      'docs/adr/README.md',
      'docs/adr/ADR-FORMAT.md',
      ...agentDocs,
    ]
    const missing = required.filter((f) => !existsSync(join(ROOT, f)))
    expect(missing, `缺少核心文档：${missing.join(', ')}`).toEqual([])
  })

  const adrFiles = () => readdirSync(join(ROOT, 'docs', 'adr')).filter((name) => /^\d{4}-.+\.md$/.test(name))

  it('ADR 编号连续不重号（重排会留下断号，断号即有人抄不到那一页）', () => {
    const files = adrFiles()
    expect(files.length, 'ADR 目录没有扫到任何文件').toBeGreaterThan(0)
    const bad = adrNumbering(files.map((name) => Number(name.slice(0, 4))))
    expect(bad, `${bad.join('；')}（只许追加，不许重排）`).toEqual([])
  })

  it('判据认得出断号与重号（正控）', () => {
    expect(adrNumbering([1, 2, 3, 4])).toEqual([])
    expect(adrNumbering([1, 2, 4]).join()).toContain('断号：3')
    expect(adrNumbering([1, 2, 2, 3]).join()).toContain('重号')
  })

  it('每个 ADR 都进索引，索引里也没有不存在的篇，且每篇恰好一行', () => {
    const files = adrFiles().map((name) => name.slice(0, 4))
    // 只认索引表第一列（`| `0001` | …`）：正文里互引别的 ADR 不算重复行。
    const listed = [...read('docs/adr/README.md').matchAll(/^\| `(\d{4})`/gm)].map((match) => pick(match, 1))
    expect(listed.length, 'ADR 索引没有解析出任何编号').toBeGreaterThan(0)
    expect(new Set(listed).size, 'ADR 索引里有重复行').toBe(listed.length)
    expect(files.filter((id) => !listed.includes(id)), '这些 ADR 没进 docs/adr/README.md').toEqual([])
    expect(listed.filter((id) => !files.includes(id)), '索引指向不存在的 ADR').toEqual([])
  })

  it('每个 ADR 第一行是标题、紧跟标题有 Status 行，且 superseded by 指向在册的那一篇', () => {
    const registered = new Set(adrFiles().map((name) => name.slice(0, 4)))
    const bad: string[] = []
    for (const name of adrFiles()) {
      const lines = readFileSync(join(ROOT, 'docs', 'adr', name), 'utf8').split(/\r?\n/)
      if (!/^# .+/.test(lines[0] ?? '')) bad.push(`${name}: 缺标题`)
      const status = /^Status: (accepted|superseded by (\d{4}))$/.exec(lines[2] ?? '')
      if (status === null) {
        bad.push(`${name}: 缺 Status 或状态不合规`)
        continue
      }
      const target = status[2]
      if (target !== undefined && !registered.has(target)) bad.push(`${name}: superseded by ${target}（不在册）`)
    }
    expect(bad, bad.join('\n')).toEqual([])
  })

  // 锚点是「读者下一步能打开的东西」：点名的文件还在、**符号也要还在**——只查路径会让
  // 「rename 之后锚点指向旧文件里的旧名字」静默活下来。判据按「同一子句里」的路径与含大写
  // 符号逐段回查（剥注释后、折行按整段）；小写通用词（`disabled` / `prefetch` 这类）不判
  // ——它们在散文里同样常见，误报比漏报更贵。
  it('锚点里点名的符号在点名的文件里现查得到（子句归属 + 去注释回查 + 折行）', () => {
    // 历史 ADR 的「当时」坐标（点名的路径已在 ALLOWED 里）不查符号归属：旧 ADR 正文保留，
    // 不改写历史；当前锚点仍按子句逐个查（路径与符号必须同子句，注释里提一嘴不算实现）。
    // ADR-FORMAT 允许锚点段折行，所以按整段（到空行）判，不只看 `锚点：` 那一物理行。
    const historical = (paths: readonly string[]): boolean =>
      paths.every((path) => path in ALLOWED || `src/${path}` in ALLOWED)
    const missing: string[] = []
    let symbolClauses = 0
    for (const doc of docFilesCorpus()) {
      if (!doc.file.startsWith('docs/adr/')) continue
      let paragraph: string[] = []
      let startIndex = 0
      const flush = (): void => {
        if (paragraph.length === 0) return
        const text = paragraph.join('\n')
        for (const clause of clauses(text)) {
          if (clause.symbols.some((symbol) => /[A-Z]/.test(symbol))) symbolClauses += 1
        }
        for (const problem of anchorOwnershipProblems(text, historical)) {
          missing.push(`${doc.file}:${startIndex} → ${problem}`)
        }
        paragraph = []
      }
      for (const [index, line] of doc.lines.entries()) {
        if (line.trimStart().startsWith('锚点：')) { flush(); startIndex = index + 1; paragraph = [line]; continue }
        if (paragraph.length === 0) continue
        if (line.trim() === '') flush()
        else paragraph.push(line)
      }
      flush()
    }
    // 非空 guard：ADR 语料读不到或解析退化成恒空时，这条先红。
    expect(symbolClauses, 'ADR 锚点里含大写符号的子句数量异常（判据可能没在查）').toBeGreaterThan(50)
    expect(missing, `锚点指着文件里已不存在的符号（改名/搬家后要同步锚点）：\n${missing.join('\n')}`).toEqual([])
  })
  it('每个 ADR 都以锚点段收尾（允许折行）', () => {
    const bad = adrFiles().filter((name) => {
      const blocks = readFileSync(join(ROOT, 'docs', 'adr', name), 'utf8')
        .split(/\r?\n\s*\r?\n/)
        .filter((block) => block.trim() !== '')
      return !/^锚点：/.test((blocks.at(-1) ?? '').trimStart())
    })
    expect(bad, `末段不是锚点：${bad.join(', ')}`).toEqual([])
  })
})

describe('文档门 · 兼容性事实单源', () => {
  const manifest = JSON.parse(read('package.json')) as CompatibilityManifest
  const releases = Object.keys(manifest.xrn1997.dshReleases)
  const window = manifest.engines.dsh

  /** 徽章只投影首末代次：全量枚举会随每次实测变长，完整名单由正文钉住。 */
  const badgeVersions = releases.length > 1 ? [pick(releases, 0), pick(releases, releases.length - 1)] : releases
  const badge = `DSH-${badgeVersions.map((version) => version.replaceAll('-', '--')).join('%20%E2%80%A6%20')}`
  /** alt 文本是同一对首末代次的第二份呈现（URL 一份、alt 一份）：两处都从这里派生，不各抄一遍。 */
  const badgeAlt = `Tested with DSH ${badgeVersions.join(' … ')}`

  const projectionDrift = (readme: string): string[] => {
    const snippets = [
      `窗口是 **\`${window}\`**`,
      `**DSH Desktop ${releases.join('、')}**`,
      `${badge}-brightgreen`,
      badgeAlt,
    ]
    return snippets.filter((snippet) => !readme.includes(snippet))
  }

  it('README 的窗口、真机名单与徽章都从 package.json 投影', () => {
    const drift = projectionDrift(read('README.md'))
    expect(drift, `README 与 package.json 不一致：\n${drift.join('\n')}`).toEqual([])
  })

  it('判据认得出窗口、名单与徽章各自漂移（正控）', () => {
    const readme = read('README.md')
    expect(projectionDrift(readme.replaceAll(window, '>=0.1.0 <0.3.0-0'))).toContain(`窗口是 **\`${window}\`**`)
    expect(projectionDrift(readme.replaceAll(pick(releases, 0), '0.0.0-not-real'))).not.toEqual([])
    expect(projectionDrift(readme.replaceAll(`${badge}-brightgreen`, 'DSH-nope-brightgreen'))).toContain(`${badge}-brightgreen`)
    expect(projectionDrift(readme.replaceAll(badgeAlt, 'Tested with DSH 0.0.0-not-real'))).toContain(badgeAlt)
  })

  it('AGENTS 只把 package.json 说成兼容性事实源', () => {
    const agents = read('AGENTS.md')
    expect(agents).toContain('事实源是 `package.json`')
    expect(agents).not.toContain('以 `package.json`、`README.md` 和 `tests/skeleton.test.ts` 为准')
  })
})

describe('文档门 · README 安装命令与数据路径投影', () => {
  // 用户照着抄的两行：装什么包、数据在哪。两个事实源各有主人（`package.json` 的 `name`、
  // `src/shared/wire.ts` 的 `TRASH_DIR_NAME`），README 只是投影——改包名 / 改目录名这里必须跟着红。
  const manifest = JSON.parse(read('package.json')) as { name: string }
  const homePath = `$DSH_HOME/${TRASH_DIR_NAME}/`
  const defaultPath = `~/.dsh/${TRASH_DIR_NAME}/`

  const installDrift = (readme: string): string[] => {
    const line = readme.split(/\r?\n/).find((candidate) => candidate.includes('dsh plugin --profile <profile> add')) ?? ''
    const target = /add\s+([^\s`]+)/.exec(line)?.[1]
    return target === manifest.name ? [] : [`安装命令应点名 ${manifest.name}（现在是 ${target ?? '缺失'}）`]
  }
  const dataPathDrift = (readme: string): string[] =>
    [homePath, defaultPath].filter((snippet) => !readme.includes(snippet)).map((snippet) => `README 缺数据路径 ${snippet}`)

  it('README 的安装命令投影 package.json 的 name', () => {
    const drift = installDrift(read('README.md'))
    expect(drift, drift.join('\n')).toEqual([])
  })

  it('README 的数据根与默认目录投影 wire.ts 的 TRASH_DIR_NAME', () => {
    const drift = dataPathDrift(read('README.md'))
    expect(drift, drift.join('\n')).toEqual([])
  })

  it('判据认得出包名与目录名各自漂移（正控）', () => {
    const readme = read('README.md')
    expect(installDrift(readme.replace(`add ${manifest.name}`, 'add @fake/renamed-plugin'))).not.toEqual([])
    expect(dataPathDrift(readme.replaceAll(TRASH_DIR_NAME, 'session-bin'))).not.toEqual([])
  })
})

describe('文档门 · 可调项事实单源', () => {
  // 三只旋钮的事实源是 `src/config.ts` 的 `DEFAULT_CONFIG`；README 的「可调项」表与 profile 的
  // `cordis.patch.yml` 示例都只投影它（ADR-0037 后果）。默认值一改，这两处跟着红。
  const entries = Object.entries(DEFAULT_CONFIG)

  const readmeDrift = (readme: string): string[] =>
    entries.filter(([key, value]) => !readme.includes(`| \`${key}\` | \`${String(value)}`)).map(([key]) => key)

  const patchDrift = (patch: string): string[] =>
    entries.filter(([key, value]) => !patch.includes(`${key}: ${String(value)}`)).map(([key]) => key)

  it('README「可调项」的默认值从 DEFAULT_CONFIG 投影', () => {
    const drift = readmeDrift(read('README.md'))
    expect(drift, `README 与 src/config.ts 不一致：\n${drift.join('\n')}`).toEqual([])
  })

  it('cordis.patch.yml 示例的默认值从 DEFAULT_CONFIG 投影', () => {
    const drift = patchDrift(read('cordis.patch.yml'))
    expect(drift, `cordis.patch.yml 与 src/config.ts 不一致：\n${drift.join('\n')}`).toEqual([])
  })

  it('判据认得出表值与示例值各自漂移（正控）', () => {
    const drifted = read('README.md').replace('| `orphanPreviewLimit` | `200`', '| `orphanPreviewLimit` | `201`')
    expect(readmeDrift(drifted)).toEqual(['orphanPreviewLimit'])
    expect(patchDrift(read('cordis.patch.yml').replace('maxJsonRefBytes: 10485760', 'maxJsonRefBytes: 1')))
      .toEqual(['maxJsonRefBytes'])
  })
})

describe('文档门 · §1 段名/动作枚举投影', () => {
  // 文档里的段名与动作名单只是投影，判据从代码派生（`ROUTES` 的 path、`apply-actions.ts` 的动作序
  // 与 `APPLY_ACTION_TABLE` 的纯度）——断言里再抄一份名单就是第二本账，文档漂了照样绿。
  const routePaths = new Set<string>(Object.values(ROUTES).map((seg) => seg.path))

  /** §1 的正文（标题行到下一个 `##` 前）；围栏代码不进比对——框图里的斜杠不是段名。 */
  const section1 = (() => {
    const lines = stripFencedCode(read('docs/architecture.md')).split(/\r?\n/)
    const at = lines.findIndex((line) => /^##\s+1\.?\s/.test(line))
    if (at < 0) return ''
    const rest = lines.slice(at + 1)
    const end = rest.findIndex((line) => /^##\s/.test(line))
    return (end < 0 ? rest : rest.slice(0, end)).join('\n')
  })()

  /** 反引号点名的段名候选：单段小写路径（`/kebab-name`）；多段或带通配的挂载形态不是段名。 */
  const SEGMENT_TOKEN = /^\/[a-z0-9]+(?:-[a-z0-9]+)*$/
  /** 前缀常量的组成段（宿主 `/api` 与插件前缀）也不是段名——从前缀派生排除，不手写白名单。 */
  const MOUNT_PARTS = new Set(
    OFFICIAL_SESSION_DELETE_API_PREFIX.split('/').filter((part) => part !== '').map((part) => `/${part}`),
  )

  const namedSegments = (section: string): Set<string> => {
    const out = new Set<string>()
    for (const m of stripFencedCode(section).matchAll(/`([^`]+)`/g)) {
      const token = pick(m, 1).trim()
      if (SEGMENT_TOKEN.test(token) && !MOUNT_PARTS.has(token)) out.add(token)
    }
    return out
  }

  /** 段名投影漂移：§1 没点名的、点了而 `ROUTES` 里没有的，各报一行。 */
  const segmentDrift = (section: string): string[] => {
    const named = namedSegments(section)
    return [
      ...[...routePaths].filter((path) => !named.has(path)).map((path) => `§1 没点名的段名：${path}`),
      ...[...named].filter((path) => !routePaths.has(path)).map((path) => `§1 点了 ROUTES 里没有的段名：${path}`),
    ]
  }

  /** 「N 个动作」那一句（到句号为止）；动作名单只认这句里的反引号词。 */
  const claimSentence = (section: string): string => {
    const at = section.search(/[0-9零一二两三四五六七八九十]+个动作/)
    if (at < 0) return ''
    const end = section.indexOf('。', at)
    return end < 0 ? section.slice(at) : section.slice(at, end)
  }

  /** 反引号里的动作词形（kebab 小写单词）；段名与带杂字符的引文不算。 */
  const actionWords = (sentence: string): Set<string> =>
    new Set(
      [...sentence.matchAll(/`([^`]+)`/g)]
        .map((m) => pick(m, 1).trim())
        .filter((word) => /^[a-z]+(?:-[a-z]+)*$/.test(word)),
    )

  /** 动作枚举投影漂移：「N 个动作」的每个计数与动作名单逐词都要对上 `APPLY_ACTIONS`。 */
  const actionDrift = (section: string): string[] => {
    const drift: string[] = []
    const claims = [...section.matchAll(/([0-9零一二两三四五六七八九十]+)个动作/g)]
    if (claims.length === 0) drift.push('§1 没有「N 个动作」的计数句')
    for (const claim of claims) {
      const n = countWord(pick(claim, 1))
      if (n !== APPLY_ACTIONS.length) drift.push(`§1 写「${pick(claim, 0)}」，APPLY_ACTIONS 是 ${APPLY_ACTIONS.length} 个`)
    }
    const names = actionWords(claimSentence(section))
    const roster: readonly string[] = APPLY_ACTIONS
    for (const action of APPLY_ACTIONS) if (!names.has(action)) drift.push(`§1 动作名单没点名：${action}`)
    for (const word of names) if (!roster.includes(word)) drift.push(`§1 动作名单点了 APPLY_ACTIONS 里没有的词：${word}`)
    return drift
  }

  /** 表的纯度词汇 → §1 的口径词汇；哪一格是哪种的**结论**从 `APPLY_ACTION_TABLE` 来，断言里不抄死。 */
  const PURITY_WORD: Record<'pure' | 'chained', string> = { pure: '纯读', chained: '写动作' }

  /** `count` 的纯度口径漂移：§1 对它的说法必须与 `APPLY_ACTION_TABLE` 那一格同口径。
   *  只要求「`count` 与纯度词在同一句、且第一个纯度词对得上」——不锁「是」这类句式，
   *  改写句子不该只为过门而保留一种语法。 */
  const purityDrift = (section: string): string[] => {
    const claim = /`count`[^。\n]{0,30}?(纯读|写动作)/.exec(section)
    if (claim === null) return ['§1 没有 `count` 的纯度口径（同一句里要有「纯读」或「写动作」）']
    const said = pick(claim, 1)
    const expected = PURITY_WORD[APPLY_ACTION_TABLE.count]
    return said === expected ? [] : [`§1 说 count 是「${said}」，表里那一格是 ${APPLY_ACTION_TABLE.count}（应说「${expected}」）`]
  }

  it('§1 反引号点名的段名与 `ROUTES` 全部 path 不多不少', () => {
    const drift = segmentDrift(section1)
    expect(drift, `段名投影漂移：\n${drift.join('\n')}`).toEqual([])
  })

  it('§1「N 个动作」的计数与动作名单逐词对上 `APPLY_ACTIONS`', () => {
    const drift = actionDrift(section1)
    expect(drift, `动作枚举漂移：\n${drift.join('\n')}`).toEqual([])
  })

  it('§1 对 `count` 的纯度表述与 `APPLY_ACTION_TABLE` 同一口径', () => {
    const drift = purityDrift(section1)
    expect(drift, `纯度口径漂移：\n${drift.join('\n')}`).toEqual([])
  })

  it('判据认得出段名、动作名单与纯度口径各自漂移（正控）', () => {
    expect(segmentDrift(section1.replaceAll('`/ping`', '`/pong`')), '换掉的段名没被认出').not.toEqual([])
    expect(segmentDrift(section1.replaceAll('`/orphans`', '')), '少点的段名没被认出').not.toEqual([])
    expect(actionDrift(section1.replace('六个动作', '七个动作')), '计数漂移没被认出').not.toEqual([])
    expect(actionDrift(section1.replaceAll('`purge`', '`purgex`')), '名单漂移没被认出').not.toEqual([])
    expect(purityDrift(section1.replace('`count` 是纯读', '`count` 是写动作')), '纯度口径漂移没被认出').not.toEqual([])
    expect(purityDrift(section1.replaceAll('`count` 是纯读', 'x')), '纯度口径没了没被认出').not.toEqual([])
  })
})

describe('文档门 · 相对链接与锚点', () => {
  it('手写文档里的相对链接与锚点都指得到东西', () => {
    const broken = docCorpus.flatMap(({ file, lines }) => brokenLinks(file, lines.join('\n')))
    expect(broken, `断链或死锚点：\n${broken.join('\n')}`).toEqual([])
  })

  it('判据认得出缺失文件与死锚点（正控）', () => {
    const readme = read('README.md')
    const missingFile = brokenLinks(join(ROOT, 'README.md'), `${readme}\n[x](definitely-missing.md)`)
    const missingAnchor = brokenLinks(join(ROOT, 'README.md'), `${readme}\n[x](#definitely-missing-anchor)`)
    expect(missingFile).not.toEqual([])
    expect(missingAnchor).not.toEqual([])
  })
})

describe('文档门 · 浏览器半的目录表投影', () => {
  /** 目录表的行形：`  ui/        抄来的控件库……        库`；名字、顺序与形态都要对得上层清单。 */
  function clientDirTable(): Array<{ name: string; kind: string }> {
    const section = read('docs/architecture.md').slice(read('docs/architecture.md').indexOf('## 3. 浏览器半'))
    const fence = /```\n([\s\S]*?)```/.exec(section)
    if (fence === null) throw new Error('architecture §3 缺目录表代码块')
    const rows = pick(fence, 1).split('\n')
      .map((line) => /^ {2}([a-z]+)\/\s+.+?\s+(库|模块)\s*$/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null)
    return rows.map((match) => ({ name: pick(match, 1), kind: pick(match, 2) }))
  }

  it('§3 目录表的目录名、顺序、形态与 tests/support/client-layers.ts 一致', () => {
    const table = clientDirTable()
    expect(table.map((row) => row.name)).toEqual([...CLIENT_DIR_ORDER])
    for (const row of table) {
      const kind = CLIENT_DIRS[row.name]
      expect(kind, `${row.name}/ 不在层清单里`).toBeDefined()
      expect(row.kind, `${row.name}/ 的形态`).toBe(kind === 'module' ? '模块' : '库')
    }
    expect(table.length).toBe(Object.keys(CLIENT_DIRS).length)
  })

  it('判据认得出目录表漂移（正控）', () => {
    const rows = clientDirTable()
    expect(rows.map((row) => row.name)).not.toEqual([...CLIENT_DIR_ORDER].reverse())
    expect(rows.some((row) => row.name === 'panel')).toBe(true)
  })
})

describe('文档门 · 截图清单', () => {
  const manifest = JSON.parse(read('screenshots.json')) as string[]
  const images = [...read('README.md').matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)]
    .map((match) => /(docs\/screenshots\/[^)\s]+)/.exec(pick(match, 1))?.[1])
    .filter((path): path is string => path !== undefined)

  const drift = (found: string[], listed: string[]): string[] => {
    const a = [...new Set(found)].sort()
    const b = [...new Set(listed)].sort()
    return [
      ...a.filter((path) => !b.includes(path)).map((path) => `README 有、清册没有：${path}`),
      ...b.filter((path) => !a.includes(path)).map((path) => `清册有、README 没有：${path}`),
    ]
  }

  it('README 截图、screenshots.json、本地文件三者一致', () => {
    expect(images.length, 'README 没有引用任何截图').toBeGreaterThan(0)
    expect(images.length, 'README 截图重复').toBe(new Set(images).size)
    expect(manifest.length, 'screenshots.json 重复').toBe(new Set(manifest).size)
    const now = drift(images, manifest)
    expect(now, now.join('\n')).toEqual([])
    for (const path of manifest) expect(pathExists(join(ROOT, path)), path).toBe(true)
    // 反方向：本地多出来的图也必须进清单，否则它既没人引用、也不会被核对。
    const local = readdirSync(join(ROOT, 'docs', 'screenshots'))
      .filter((name) => /\.(png|jpe?g)$/i.test(name))
      .map((name) => `docs/screenshots/${name}`)
    expect(local.filter((path) => !manifest.includes(path)), '本地有、清单没有').toEqual([])
  })

  it('判据认得出漂移（正控）', () => {
    expect(drift([...images, 'docs/screenshots/extra.png'], manifest)).not.toEqual([])
    expect(drift(images, [...manifest, 'docs/screenshots/extra.png'])).not.toEqual([])
  })
})

describe('文档门 · README 撤销停留秒数投影', () => {
  // README 的「N 秒」是 `UNDO_HOLD_MS` 的手抄投影：用户要看得懂的数字，但数字的家是那颗常量——
  // 停留时长一改 README 就静默说谎。判据从常量派生整秒数，README 里每一处「N 秒」（阿拉伯或中文数字）
  // 都必须与它一致；常量不是整秒时判据先红，免得四舍五入替它圆谎。
  // 口径代价：README 目前每处秒数都指撤销停留；将来出现别的秒数时，先想清楚它是谁的投影再放行。
  const holdMs = Number(/export const UNDO_HOLD_MS = (\d+)/.exec(read('src/client/state/undo-notices.ts'))?.[1] ?? '')
  const holdSeconds = holdMs / 1000
  // 数字 token 连小数一起收：「1.6 秒」是本仓的动效时长词，只收整数会把它截成「6 秒」与停留秒数撞车、误判为投影一致。
  const PHRASE = /([0-9零一二两三四五六七八九十]+(?:\.[0-9]+)?)\s*秒/g

  const holdDrift = (readme: string): string[] =>
    [...readme.matchAll(PHRASE)]
      .filter((match) => countWord(pick(match, 1)) !== holdSeconds)
      .map((match) => pick(match, 0))

  it('UNDO_HOLD_MS 派生得出来且是整秒（判据不能对着空派生报绿）', () => {
    expect(Number.isFinite(holdMs) && holdMs > 0, '没解析到 UNDO_HOLD_MS，派生判据会空转').toBe(true)
    expect(holdMs % 1000, 'UNDO_HOLD_MS 不是整秒，README 的「N 秒」投影失去唯一读数').toBe(0)
  })

  it('README 里确实有「N 秒」的计数句（判据不能空转）', () => {
    expect([...read('README.md').matchAll(PHRASE)].length, 'README 没有「N 秒」，判据空转').toBeGreaterThan(0)
  })

  it('README 的「N 秒」全部投影 UNDO_HOLD_MS', () => {
    const drift = holdDrift(read('README.md'))
    expect(drift, `README 与 src/client/state/undo-notices.ts 不一致：\n${drift.join('\n')}`).toEqual([])
  })

  it('判据认得出停留秒数漂移（正控）', () => {
    expect(holdDrift(`一条 ${holdSeconds} 秒的撤销`)).toEqual([])
    expect(holdDrift(`一条 ${holdSeconds + 1} 秒的撤销`)).toEqual([`${holdSeconds + 1} 秒`])
    // 小数写法整token 解析不出数值 ⇒ 照样报漂移，不许截尾到整数位混过去。
    expect(holdDrift('胶囊 1.6 秒后收起')).toEqual(['1.6 秒'])
  })
})

describe('文档门 · 场景份数派生对账', () => {
  // 「N 份现场」是会腐烂的计数：份数的家是 `ClientScene` 的成员数，语料（根文档 + docs/** + src / tests
  // 的正文与注释，自排除本文件）里点到「N 份…现场」总数就必须与派生值一致；ADR 正文原则上不写这份计数
  // （ADR-FORMAT：不抄会腐烂的计数），历史说法由 git 承担。只查总数断言：「新增一份现场」「第二份现场」
  // 是不定指用法不是总数（总数在非空守卫下不可能是一或二）。
  const ifaceBody = /export interface ClientScene \{([\s\S]*?)\n\}/.exec(read('src/client/scene.ts'))?.[1] ?? ''
  const sceneCount = [...ifaceBody.matchAll(/readonly \w+: \w+Scene\b/g)].length
  // 数字 token 连小数一起收（同「N 秒」判据）：截尾会让「2.8 份现场」冒充 8 份混过对账。
  const PHRASE = /([0-9零一二两三四五六七八九十]+(?:\.[0-9]+)?)\s*份(?:跨槽位)?现场/g
  const corpusText = corpus.map(({ lines }) => lines.join('\n')).join('\n')

  const sceneCountDrift = (docs: string): string[] =>
    [...docs.matchAll(PHRASE)]
      .filter((match) => {
        const value = countWord(pick(match, 1))
        return value !== undefined && value < 3 ? false : value !== sceneCount
      })
      .map((match) => `「${pick(match, 0)}」≠ src/client/scene.ts 派生的 ${sceneCount} 份`)

  it('ClientScene 成员数派生得出来（判据不能对着空派生报绿）', () => {
    expect(sceneCount, 'ClientScene 成员解析为空，派生判据会空转').toBeGreaterThan(3)
  })

  it('语料里确实有「N 份现场」的计数句（判据不能空转）', () => {
    expect([...corpusText.matchAll(PHRASE)].length, '语料里没有「N 份现场」计数句，判据空转').toBeGreaterThan(0)
  })

  it('文档与代码注释里的「N 份现场」总数全部对上 ClientScene 的成员数', () => {
    const drift = sceneCountDrift(corpusText)
    expect(drift, `场景份数漂移：\n${drift.join('\n')}`).toEqual([])
  })

  it('判据认得出份数漂移与认不出的数字写法，放过不定指（正控）', () => {
    expect(sceneCountDrift(`${sceneCount} 份现场、${sceneCount} 份跨槽位现场`)).toEqual([])
    expect(sceneCountDrift('新增一份现场、不能造第二份现场')).toEqual([])
    expect(sceneCountDrift('三份现场').length, '份数漂移没被认出').toBe(1)
    expect(sceneCountDrift('十份现场').length, '数字解析没接上').toBe(1)
    expect(sceneCountDrift('2.8 份现场').length, '小数写法截尾冒充整数没被认出').toBe(1)
  })
})
