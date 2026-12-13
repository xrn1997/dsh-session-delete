// 字典的**接线**闸：盘上的语言文件 ↔ `COPY_LOCALES` ↔ 注册表。
//
// 内容（键齐不齐、占位符、中文漏进外语、整句照抄英文）归 `scripts/check-i18n.ts`：它跑在门里，
// 判据只有一份。这里只剩接线——`COPY_LOCALES` 只有 import `copy.ts` 才认得出，脚本读不到模块。
// 读写走 `process.cwd()`（同 `tests/client/ui/styles.test.ts`）：jsdom project 里 `import.meta.url` 不是 file URL。
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COPY_LOCALES } from '../../../src/client/lib/copy.js'

const DIR = join(process.cwd(), 'src/client/lib')
const FILE_PATTERN = /^copy-data\.(.+)\.json$/

function shippedLocales(): string[] {
  const locales: string[] = []
  for (const name of readdirSync(DIR)) {
    const locale = FILE_PATTERN.exec(name)?.[1]
    if (locale !== undefined) locales.push(locale)
  }
  return locales
}

describe('界面字典的接线', () => {
  it('盘上的语言文件与 `COPY_LOCALES` 一一对应（加文件忘了登记，或登记了没文件，都红）', () => {
    expect(shippedLocales().sort()).toEqual([...COPY_LOCALES].sort())
  })
})
