/**
 * 浏览器剪贴板写入（**照抄** `@deepseek-ai/dsh-client-ui-primitives@0.3.0-rc.1` 的
 * `src/client/clipboard.ts`；出处与改写规则见 `ui.css` 头注，差异列在下面）。
 *
 * 宿主会话流里每颗「复制」按钮走的都是这一条路：先异步 Clipboard API；缺席（jsdom、非安全上下文——
 * 用 `http://<LAN IP>` 打开面板就是这个档）或被拒（权限拒绝）再退回隐藏 textarea +
 * `execCommand('copy')`。兜底会改页面选区与焦点，所以写完把焦点还给触发它的那颗按钮——
 * 键盘用户不该因为点了一次复制就被扔回页首。
 *
 * 与官方的三处差异（都是减法）：
 * - 注释与命名改成本仓口径；官方那套 oxlint 抑制改成本仓 ESLint 的逐行抑制。
 * - 判定顺序、返回值与焦点还原逐字不动：调用方只认「有没有写成功」这一个事实。
 * - 不导出 `writeWithClipboardApi`：本插件只有 `writeClipboard` 一个入口。
 */

/** 只试异步 Clipboard API；被拒时返回 false，让调用方去试 `execCommand`。 */
async function writeWithClipboardApi(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // 权限被拒会挡住异步 API，而 `execCommand` 未必被挡；下面还会试一次。
    return false
  }
  return true
}

/**
 * 把文本写进宿主剪贴板：优先异步 Clipboard API，缺席或不接受时退回
 * `execCommand('copy')`。兜底只在触发它的用户手势仍有效时成功（选区被临时替换）。
 * @param text - 两条路径都传入原文，换行转换由浏览器或系统处理。
 * @returns 只有浏览器接受了这次写入才是 true。
 */
export async function writeClipboard(text: string): Promise<boolean> {
  // lib.dom 把 `clipboard` 钉成非可选，非安全上下文运行时却确实没有它——这个守卫正是为那个缺口。
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- 运行时缺口，不是类型冗余。
  if (typeof navigator.clipboard?.writeText === 'function') {
    if (await writeWithClipboardApi(text)) return true
  }
  // `execCommand('copy')` 是异步 API 缺席或被拒时唯一还能用的兜底；已弃用但有意保留。
  /* eslint-disable @typescript-eslint/no-deprecated -- 已弃用的兜底，宿主自己也留着它。 */
  const exec = typeof document.execCommand === 'function' ? document.execCommand.bind(document) : undefined
  if (exec === undefined) return false
  // 选中 textarea 会把焦点挪走；记下来，写完还回去。
  const focused = document.activeElement
  const el = document.createElement('textarea')
  el.value = text
  el.setAttribute('readonly', '')
  el.style.position = 'fixed'
  el.style.left = '-9999px'
  try {
    document.body.appendChild(el)
    el.select()
    return exec('copy')
  } catch {
    return false
  } finally {
    el.remove()
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true })
  }
  /* eslint-enable @typescript-eslint/no-deprecated */
}
