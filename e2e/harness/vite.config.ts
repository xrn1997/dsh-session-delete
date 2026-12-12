import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

/**
 * 台架只服务浏览器半的源码；允许读到仓根下的 `src/`。
 *
 * `.css` 在这里按「一段字符串」导出，与 tsdown 的 `?dsh-css-text` 同形：浏览器半的 `styles.ts`
 * 用 `import css from './ui.css'` 取文本再注入 `<style>`，Vite 默认不提供 default 导出。
 */
const CSS_TEXT = '.js?dsh-css-text'

function pathOf(id: string): string {
  const clean = id.startsWith('file:') ? fileURLToPath(id) : id.replace(/^\/@fs\//, '')
  return clean.replace(/\?.*$/, '')
}

const cssTextPlugin = {
  name: 'dsh-session-delete-css-text',
  enforce: 'pre' as const,
  resolveId(id: string, importer: string | undefined): string | null {
    if (!id.endsWith('.css')) return null
    const file = id.startsWith('.') && importer !== undefined ? resolve(dirname(pathOf(importer)), id) : pathOf(id)
    return `${file}${CSS_TEXT}`
  },
  load(id: string): string | null {
    if (!id.endsWith(CSS_TEXT)) return null
    const css = readFileSync(id.slice(0, -CSS_TEXT.length), 'utf8').replace(/\r\n/g, '\n')
    return `export default ${JSON.stringify(css)}`
  },
}

export default defineConfig({
  plugins: [cssTextPlugin],
  server: {
    fs: { allow: ['../..'] },
  },
})
