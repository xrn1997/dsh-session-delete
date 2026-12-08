import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { cssTextModule } from '../tsdown.config.js'
import { must, pick } from './support/fixture.js'

/**
 * 换行进产物这条路的两个家，各钉一半。
 *
 * - **构建期归一**（`tsdown.config.ts` 的 CSS 文本模块）：CSS 是被当字符串抄进 bundle 的，
 *   工作树换行只能在这里被拦住。钉它的输入输出，不钉构建日志。
 * - **包门口径**（`scripts/eol-check.ts`）：随包的文本不许带 CR，二进制豁免。判据本体是独立脚本，
 *   由 `node` 直接跑（原生剥离类型），所以按本仓脚本的既有走法：合成临时根 + 小驱动 import 真身，
 *   钉的是真判据，不是测试里另抄一遍规则。
 *
 * 驱动写 `.mts` 而不是 `.ts`：临时根没有 `package.json`，`.ts` 的制式得靠 ESM 语法探测，`.mts` 天生就是
 * ESM——这条门不押在探测开关上（CI 的 Node 代次与本机未必相同）。
 */

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const MODULE_URL = pathToFileURL(join(ROOT, 'scripts', 'eol-check.ts')).href

interface Case {
  name: string
  files: Record<string, string>
  order?: string[]
}

const DRIVER = `
import { readFileSync } from 'node:fs'
import { checkEndings } from '${MODULE_URL}'
const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const out = {}
for (const item of spec.cases) {
  const paths = item.order ?? Object.keys(item.files)
  out[item.name] = checkEndings((path) => item.files[path], paths)
}
process.stdout.write(JSON.stringify(out))
`

/** 一次 spawn 跑完一批用例；返回按用例名索引的说明数组。缺用例名即夹具与断言脱节。 */
function run(cases: Case[]): Record<string, string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'eol-check-'))
  writeFileSync(join(dir, 'driver.mts'), DRIVER)
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ cases }))
  const result = spawnSync(process.execPath, [join(dir, 'driver.mts'), join(dir, 'spec.json')], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return JSON.parse(result.stdout) as Record<string, string[]>
}

const noticesOf = (out: Record<string, string[]>, name: string): string[] => must(out[name], `用例「${name}」的读数`)

describe('包内换行判据', () => {
  it('LF 文本全绿', () => {
    const out = run([{
      name: 'clean',
      files: {
        'README.md': '第一行\n第二行\n',
        'LICENSE': 'Apache License\nVersion 2.0\n',
        'lib/index.js': 'const a = 1\nexport { a }\n',
        'lib/client.js': 'var css = "a\\nb"\n',
        'locale/zh.json': '{"meta.title":"回收站"}\n',
      },
    }])
    expect(noticesOf(out, 'clean')).toEqual([])
  })

  it('CRLF 与孤立 CR 各报一条，点名文件并给数量', () => {
    const out = run([
      { name: 'crlf', files: { 'LICENSE': 'Apache License\r\nVersion 2.0\r\n' } },
      { name: 'lone-cr', files: { 'docs/DETAIL.md': '一行\r另一行' } },
    ])
    const crlf = noticesOf(out, 'crlf')
    expect(crlf).toHaveLength(1)
    const first = must(pick(crlf, 0), 'CRLF 那条说明')
    expect(first).toContain('LICENSE')
    expect(first).toContain('带 CR')
    expect(first).toContain('CRLF=2')
    const lone = noticesOf(out, 'lone-cr')
    expect(lone).toHaveLength(1)
    expect(must(pick(lone, 0), '孤立 CR 那条说明')).toContain('孤立 CR=1')
  })

  it('豁免只豁免二进制：图片里的 CR 是数据，SVG 照查', () => {
    const out = run([{
      name: 'binary',
      files: {
        'docs/screenshots/screenshot-01.png': '‰PNG\r\n\x1a\n 数据里带 CRLF\r\n',
        'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>\r\n',
      },
    }])
    const notices = noticesOf(out, 'binary')
    // 豁免名单若被写宽成「按目录跳过」，这张 SVG 就漏了——两条一起钉住边界。
    expect(notices.some((notice) => notice.includes('icon.svg'))).toBe(true)
    expect(notices.some((notice) => notice.includes('screenshot'))).toBe(false)
  })

  it('读不到的文件交给文件对账，换行判据不重复报', () => {
    const out = run([{ name: 'missing', files: {}, order: ['lib/client.js', 'LICENSE'] }])
    expect(noticesOf(out, 'missing')).toEqual([])
  })
})

describe('CSS 内联的换行归一（构建期那个唯一的入口）', () => {
  it('CRLF 输入出来的模块体里没有 CR', () => {
    const body = cssTextModule('.a { color: red }\r\n.b { color: blue }\r\n')
    expect(body).not.toContain('\r')
    expect(body).not.toContain('\\r')
    expect(body).toContain('.a { color: red }\\n.b { color: blue }\\n')
  })

  it('LF 输入逐字不动，孤立 CR 也不留（归一只管换行，不重排内容）', () => {
    const lf = cssTextModule('.a { color: red }\n')
    expect(lf).toBe('export default ".a { color: red }\\n"')
    expect(cssTextModule('.a { color: red }\n')).not.toContain('\\r')
  })
})
