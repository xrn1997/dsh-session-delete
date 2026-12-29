#!/usr/bin/env node
/**
 * GitHub Release 正文生成器：发版工作流（`.github/workflows/release.yml`）把它的输出交给
 * `gh release create --notes-file`。
 *
 * 为什么不是 `--generate-notes`：那条生成的是 commit / PR 列表，用户读不出「这一版能干什么、
 * 怎么装、升级注意什么」。「每个版本改了什么」的家是 `CHANGELOG.md`（发版流程第 2 步写发布记录），
 * 本脚本只做投影，一条事实一个家：
 * - 📋 版本与兼容 ← `package.json`（name / version / `engines.dsh` / 真机账本 `xrn1997.dshReleases`）
 * - ✨ 更新内容 ← `CHANGELOG.md` 该版条目原文；文中的 `ADR-NNNN` 链接到本次发版标签，避免后续移除篇目导致旧版链接失效
 * - ✅ 发布验证 ← 发版工作流实跑项；`gates` 的门链从 `scripts.gates` 原样投影，不抄第二份清单
 * - 📦 安装 ← 由 name / version 派生的安装命令；compare 链接的上一版取 CHANGELOG 的上一条目
 *
 * CHANGELOG 里查不到该版条目就红，不编正文：宁可没有 Release，正文也不许是编的。
 * 真机代次不在这里手写——真机账本 `xrn1997.dshReleases` 是唯一出处。
 *
 * 指定 --version 重建时按本地标签查找 ADR。找不到旧版标签时只保留原文，避免生成失效链接。
 * 用法：node scripts/release-notes.ts [--root <仓根>] [--version <版本>] <输出文件>
 * （缺省仓根取脚本所在仓库，版本取 `package.json` 的 `version`。）
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本脚本读到的 `package.json` 面：只列它真用到的键，多一个都不声明。 */
interface PackageFacts {
  name: string
  version: string
  engines?: { dsh?: string }
  scripts?: Record<string, string>
  repository?: { url?: string }
  xrn1997?: { dshReleases?: Record<string, string> }
}

interface Options {
  readonly root: string
  readonly version: string | undefined
  readonly out: string
}

interface ChangelogSection {
  readonly body: string
  /** CHANGELOG 里紧挨着的上一条版本标题；首个版本为 undefined。 */
  readonly previous: string | undefined
}

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function parseArgs(argv: readonly string[]): Options {
  const options: { root: string; version: string | undefined; out: string | undefined } = {
    root: DEFAULT_ROOT,
    version: undefined,
    out: undefined,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '--root' || arg === '--version') {
      const value = argv[index + 1]
      if (value === undefined) fail(`${arg} 缺参数`)
      index += 1
      if (arg === '--root') options.root = resolve(value)
      else options.version = value
    } else if (options.out === undefined) {
      options.out = arg
    } else {
      fail(`多余参数：${arg}`)
    }
  }
  const { root, version, out } = options
  if (out === undefined) fail('用法：node scripts/release-notes.ts [--root <仓根>] [--version <版本>] <输出文件>')
  return { root, version, out }
}

/** CHANGELOG 版本标题形如 `## [0.9.0] - 2026-11-15`；文件顺序即从新到旧。 */
function changelogSection(markdown: string, version: string): ChangelogSection | undefined {
  const headings = [...markdown.matchAll(/^## \[([^\]]+)\] - .*$/gm)]
  const index = headings.findIndex((match) => match[1] === version)
  if (index === -1) return undefined
  const current = headings[index]
  if (current === undefined) return undefined
  const next = headings[index + 1]
  const start = (current.index ?? 0) + (current[0] ?? '').length
  const end = next?.index ?? markdown.length
  return { body: markdown.slice(start, end).trim(), previous: next?.[1] }
}

/** `git+https://github.com/x/y.git` → `https://github.com/x/y`。 */
function repoWebUrl(repository: PackageFacts['repository']): string {
  return (repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '')
}

const tag = (version: string): string => `V${version}`

/** 重建旧版时，今天的目录可能少了旧篇，也可能多了当时还不存在的新篇。 */
function adrPaths({ root, version }: Options, currentVersion: PackageFacts['version']): string[] {
  if (version !== undefined) {
    const ref = `refs/tags/${tag(version)}`
    const tree = spawnSync('git', ['ls-tree', '-r', '-z', '--name-only', ref, '--', 'docs/adr'], {
      cwd: root,
      encoding: 'utf8',
    })
    if (tree.status === 0) return tree.stdout.split('\0')
    if (version !== currentVersion) {
      console.warn(`无法读取本地标签 ${ref}，保留 ADR 编号原文。请在有该标签的仓库中重建链接。`)
      return []
    }
  }

  // 日常发版与未打标签的同版预览都从检出目录读取，无须完整 Git 历史。
  try {
    return readdirSync(join(root, 'docs/adr')).map((name) => `docs/adr/${name}`)
  } catch {
    return []
  }
}

/** 只补正文中的裸编号。完整 Markdown 链接与行内代码原样保留。 */
function linkifyAdr(text: string, paths: readonly string[], blobUrl: string): string {
  const files = new Map<string, string>()
  for (const path of paths) {
    const number = /^docs\/adr\/(\d{4})-[^/]+\.md$/.exec(path)?.[1]
    if (number !== undefined) files.set(number, path)
  }
  if (files.size === 0) return text
  return text.replace(
    /(`+[^`]*`+|\[[^\]]*\]\([^)]*\))|(?<![[`])\bADR-(\d{4})\b/g,
    (whole: string, protectedSpan: string | undefined, num: string): string => {
      if (protectedSpan !== undefined) return whole
      const file = files.get(num)
      return file === undefined ? whole : `[${whole}](${blobUrl}/${file})`
    },
  )
}

interface BuildNotesInput {
  readonly pkg: PackageFacts
  readonly version: string
  readonly section: ChangelogSection
  readonly adrFiles: readonly string[]
}

function buildNotes({ pkg, version, section, adrFiles }: BuildNotesInput): string {
  const repoUrl = repoWebUrl(pkg.repository)
  if (!repoUrl) fail('package.json 缺 repository.url：compare 与 ADR 链接没处可指')
  // 判据是「有没有可投影的值」，不是「键在不在」：空串投出来是一对空反引号，正是这里要拦的编造。
  const dshWindow = pkg.engines?.dsh
  if (!dshWindow) fail('package.json 缺 engines.dsh：兼容窗口没处可指')
  const gates = pkg.scripts?.gates
  if (!gates) fail('package.json 缺 scripts.gates：发布验证的门链没处可指')

  const ledger = Object.keys(pkg.xrn1997?.dshReleases ?? {})
  const tarball = `${pkg.name.replace('@', '').replace('/', '-')}-${version}.tgz`

  const lines = ['## 📋 版本与兼容', '', `- 插件版本：\`${pkg.name}@${version}\``, `- DSH 兼容窗口：\`${dshWindow}\``]
  if (ledger.length > 0) {
    lines.push(
      `- 真机实测覆盖 DSH ${ledger.map((v) => `\`${v}\``).join('、')}。桌面端和 Web 端各自的实测范围见 [README「兼容性」](${repoUrl}/blob/${tag(version)}/README.md#兼容性)。`,
    )
  }
  lines.push(
    '',
    '## ✨ 更新内容',
    '',
    linkifyAdr(section.body, adrFiles, `${repoUrl}/blob/${tag(version)}`),
    '',
    '## ✅ 发布验证',
    '',
    `- 本次发版工作流实跑并通过 \`pnpm gates\`（\`${gates}\`）与 Release 资产的包内树对账`,
    '- 真机验证不在 CI 内：真跑过的宿主代次见上「真机实测」',
    '',
    '## 📦 安装',
    '',
    `下载本页资产 \`${tarball}\`（免构建安装包）：`,
    '',
    '```bash',
    `dsh plugin --profile <profile> add ./${tarball}`,
    '```',
    '',
    'npm（上架后）：',
    '',
    '```bash',
    `dsh plugin --profile <profile> add ${pkg.name}@${version}`,
    '```',
    '',
    '装完重启宿主；三种装法与注意见 README「安装」。',
  )
  if (section.previous) {
    lines.push(
      '',
      `完整变更记录：[${tag(section.previous)}...${tag(version)}](${repoUrl}/compare/${tag(section.previous)}...${tag(version)})`,
    )
  }
  return `${lines.join('\n')}\n`
}

const options = parseArgs(process.argv.slice(2))
const pkg = JSON.parse(readFileSync(join(options.root, 'package.json'), 'utf8')) as PackageFacts
const version = options.version ?? pkg.version
const changelog = readFileSync(join(options.root, 'CHANGELOG.md'), 'utf8')
const section = changelogSection(changelog, version)
if (section === undefined) fail(`CHANGELOG.md 里没有 [${version}] 的条目；按发版流程先写发布记录（追加这一版）再发。`)

const notes = buildNotes({ pkg, version, section, adrFiles: adrPaths(options, pkg.version) })
const out = resolve(options.out)
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, notes, 'utf8')
console.log(
  `Release 正文已写入 ${out}（${version}${section.previous ? `，上一版 ${section.previous}` : '，首个版本无 compare 段'}）`,
)
