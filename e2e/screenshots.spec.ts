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
