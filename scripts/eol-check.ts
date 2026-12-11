#!/usr/bin/env node
/**
 * 包内换行判据（`scripts/verify-pack.ts` 调用；判据只在这里写一遍）。
 *
 * 守的是「同一 tag 两条发布渠道能复现到字节」。npm 那条在本机跑 `npm publish`，GitHub 那条在 Linux
 * runner 上跑——两边读的都是**工作树**，而 `.gitattributes` 的 `* text=auto eol=lf` 只约束 git 检出：
 * 检出之后被本机工具原地改回 CRLF 的文件，git 读入时归一，`git status` 照样干净，这条漂移在提交面
 * 完全隐形。审计实测过一次：同一 tag 的 `LICENSE`、`cordis.patch.yml`、两份 `docs/DETAIL*.md` 在
 * npm 包里带 CRLF、在 Release 资产里是 LF。
 *
 * 两条规则与各自的例外：
 * 1. **二进制不查**：图片与字体里的 `0x0D 0x0A` 是数据不是换行（随包的截图就是这样）。
 * 2. **文本不许出现 CR**：`\r\n` 与孤立 `\r` 都算。
 *
 * 被内联成字符串的 CSS 不归这里——那条路在构建期就归一了（`tsdown.config.ts` 的 CSS 文本模块），
 * 判据不重复写第二遍。
 */

/** 随包二进制：CR 是数据，不参与换行判据。 */
const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.zip',
  '.gz',
])

const extOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot === -1 ? '' : base.slice(dot).toLowerCase()
}

/**
 * 逐条判包内文件的换行。`read` 由调用方给（盘上读 / 测试里的替身），返回 `undefined` 表示读不到——
 * 文件集合对不对是 `verify-pack.ts` 的双向对账管的，这里不重复判。
 * @param read 按包内相对路径读文本；读不到回 undefined
 * @param paths 包内相对路径，POSIX 写法
 * @returns 不一致的说明；空数组即通过
 */
export function checkEndings(read: (path: string) => string | undefined, paths: readonly string[]): string[] {
  const notices: string[] = []
  for (const path of paths) {
    if (BINARY_EXTENSIONS.has(extOf(path))) continue
    const text = read(path)
    if (text === undefined) continue
    const crlf = (text.match(/\r\n/g) ?? []).length
    const loneCr = (text.match(/\r(?!\n)/g) ?? []).length
    if (crlf > 0 || loneCr > 0) {
      notices.push(
        `包内文本带 CR：${path}（CRLF=${crlf} 孤立 CR=${loneCr}）——工作树换行没归一，两条发布渠道会按构建机分叉`,
      )
    }
  }
  return notices
}
