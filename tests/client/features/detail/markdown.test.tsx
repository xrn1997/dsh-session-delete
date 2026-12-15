/**
 * `MarkdownBody` 的 memo 契约：宿主换语言时 `t` 的身份不变、只有输出变，所以 comparator 靠 `probe`；
 * 截断位也是输入之一。围栏块复制按钮的文案是这两条输入的可见投影，用它当读数（ADR-0103：只判用户
 * 可见后果，不判 CSS 与类名）。
 */
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MarkdownBody } from '../../../../src/client/features/detail/markdown.js'
import { localeProbe, type Translate } from '../../../../src/client/lib/copy.js'
import enData from '../../../../src/client/lib/copy-data.en.json'
import zhData from '../../../../src/client/lib/copy-data.zh.json'

/** 同一个 `t` 身份、按活动语言换输出——宿主 locale 服务就是这个形态。 */
let locale: 'zh' | 'en' = 'zh'
const t: Translate = (key) => (locale === 'zh' ? zhData[key] : enData[key])

const body = (probe: string, truncated: boolean) => (
  <MarkdownBody text={'```ts\nconst answer = 42\n```'} t={t} probe={probe} truncated={truncated} />
)

describe('MarkdownBody 的 memo 契约', () => {
  it('换语言时围栏块的复制按钮跟着换文案', () => {
    locale = 'zh'
    const { rerender } = render(body(localeProbe(t), false))
    expect(screen.getByRole('button', { name: '复制代码' })).toBeVisible()

    locale = 'en'
    rerender(body(localeProbe(t), false))
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeVisible()
  })

  it('截断位变化时按钮文案跟着变', () => {
    locale = 'zh'
    const { rerender } = render(body(localeProbe(t), false))
    expect(screen.getByRole('button', { name: '复制代码' })).toBeVisible()

    rerender(body(localeProbe(t), true))
    expect(screen.getByRole('button', { name: '复制代码（已截断）' })).toBeVisible()
  })
})
