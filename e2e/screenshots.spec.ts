import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

/** 文档截图的可复现来源：同一台架、同一份假远端，改完界面后跑 `pnpm test:e2e` 重拍。 */
test.use({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 })

test('生成 README 截图：主面板 / 维护工作区 / 可调项', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('row').filter({ hasText: '会话甲' })).toBeVisible()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-01.png') })

  await page.getByRole('button', { name: '维护' }).click()
  const nav = page.getByRole('navigation', { name: '维护项目' })
  await expect(nav).toBeVisible()
  await expect(page.getByRole('button', { name: '筛选预览' })).toBeVisible()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-04.png') })

  await nav.getByRole('button', { name: '可调项' }).click()
  await expect(page.getByLabel('孤儿附件预览条数')).toBeVisible()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-05.png') })
})

test('生成详情截图：提问目录与每条消息的复制', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  await expect(page.getByRole('navigation', { name: '提问目录' })).toBeVisible()

  // 有 hover 的设备默认不画复制钮：先停在这条消息上，截到的才是读者真能看到的样子。
  await page.locator('[data-dsh-session-delete="trash-detail"] [data-sd-msg="assistant"]').hover()
  await expect(page.getByRole('button', { name: '复制助手这条消息' })).toHaveCSS('opacity', '1')
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-06.png') })
})
