/**
 * 真宿主会话行的 DOM 替身：`data-row-key` 是点击守卫认行的唯一凭据，行自己的 click 监听模拟
 * 「切会话」。`batch-bar` 与 `host-rows` 两处用例都自己造一份，逐字相同，收在这里。
 */
export interface FakeHostRow {
  readonly row: HTMLDivElement
  readonly title: HTMLSpanElement
  readonly opened: () => number
}

/** 造一行挂到 `document.body`；调用方自己负责清理（`fakeRows` / `afterEach`）。 */
export function fakeHostRow(sessionId: string, titleText = 'A'): FakeHostRow {
  const row = document.createElement('div')
  row.setAttribute('data-row-key', `session:${sessionId}`)
  const title = document.createElement('span')
  title.textContent = titleText
  row.appendChild(title)
  document.body.appendChild(row)
  let count = 0
  row.addEventListener('click', () => {
    count += 1
  })
  return { row, title, opened: () => count }
}
