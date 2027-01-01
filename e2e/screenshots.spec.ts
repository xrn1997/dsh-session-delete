import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

/** 文档截图的可复现来源：同一台架、同一份假远端，改完界面后跑 `pnpm screenshots` 重拍。 */
test.use({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2 })

test.beforeEach(async ({ page }) => {
  await page.goto('/?nativeDelete')
  await expect(page.getByRole('row').filter({ hasText: '会话甲' })).toBeVisible()
  // 临时调研不进入长期文档。只在截图用的浏览器上下文中关闭。
  const survey = page.locator('[data-dsh-session-delete="survey-banner"]')
  if (await survey.isVisible()) await survey.getByRole('button', { name: '关闭调研提示' }).click()
  await expect(survey).toBeHidden()
})

test('生成 README 截图：主面板 / 维护工作区 / 可调项', async ({ page }) => {
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-01.png') })

  await page.getByRole('button', { name: '维护' }).click()
  const nav = page.getByRole('navigation', { name: '维护项目' })
  await expect(nav).toBeVisible()
  await expect(page.getByRole('button', { name: '筛选预览' })).toBeVisible()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-04.png') })

  await nav.getByRole('button', { name: '可调项' }).click()
  await expect(page.getByRole('switch', { name: '接管系统删除操作' })).toBeChecked()
  await expect(page.getByLabel('孤儿附件预览条数')).toBeVisible()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-05.png') })
})

test('生成详情截图：提问目录、每条消息与代码块的复制', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  await expect(page.getByRole('navigation', { name: '提问目录' })).toBeVisible()

  await page.getByRole('button', { name: /工作步骤.*2 步/ }).click()
  await expect(page.getByRole('button', { name: /read_projection/ })).toBeVisible()

  // 有 hover 的设备默认不画复制钮（代码块连底板一起藏）：先确认默认态，再停在代码块上截图。
  const codeChip = page
    .locator('[data-dsh-session-delete="detail-code"] [data-dsh-session-delete="detail-copy"]')
    .first()
  await expect(codeChip).toHaveCSS('opacity', '0')
  await page.locator('[data-dsh-session-delete="detail-code"]').first().hover()
  await expect(page.getByRole('button', { name: '复制助手这条消息' })).toHaveCSS('opacity', '1')
  await expect(page.getByRole('button', { name: '复制代码' })).toHaveCSS('opacity', '1')
  await expect(codeChip).toHaveCSS('opacity', '1')
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-06.png') })
})

test('生成检索结果与会话信息截图', async ({ page }) => {
  await page.getByRole('searchbox').fill('会话')
  const results = page.getByRole('grid', { name: '检索结果' })
  await expect(results.getByRole('row')).toHaveCount(2)
  await expect(page.getByRole('button', { name: '在完整详情中打开' })).toBeVisible()
  await page.getByRole('searchbox').blur()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-07.png'), animations: 'disabled' })

  await page.getByRole('button', { name: '清除检索' }).click()
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  await page.getByRole('button', { name: '会话信息' }).click()
  const dialog = page.getByRole('dialog', { name: '会话信息' })
  await expect(dialog.getByText('工具调用')).toBeVisible()
  await page.screenshot({ path: resolve('docs/screenshots/screenshot-08.png'), animations: 'disabled' })
})
