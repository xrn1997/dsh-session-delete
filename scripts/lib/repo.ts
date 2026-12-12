/**
 * 门脚本共用的仓库事实：根目录、相对路径与 `src/` 源码清单。
 *
 * `src/` 源码清单的遍历只有 `tests/support/corpus.ts` 这一份；三个结构门从这里取，包形门的子集遍历
 * 也调同一份 `collectFiles`（过滤器按各自判据给）。扩展名或跳过规则变化时改一处，不会让某个门悄悄扫另一份文件集。
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectFiles } from '../../tests/support/corpus.ts'

/** 仓根（`scripts/lib/` 往上两层）。 */
export const ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** 绝对路径 → 仓内正斜杠相对路径。 */
export const rel = (abs: string): string => abs.slice(ROOT.length).split(/[\\/]/).join('/')

/** `src/` 下的全部 TS/TSX，仓内相对路径、排序后。 */
export function sourceFiles(): readonly string[] {
  return collectFiles(join(ROOT, 'src'), /\.(?:ts|tsx)$/)
    .map(rel)
    .sort()
}
