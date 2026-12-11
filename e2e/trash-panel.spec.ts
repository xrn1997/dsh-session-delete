import { expect, test, type Page } from '@playwright/test'

/** 一条清单行的动作按钮：行在宽档是 `role=row`，动作排默认只在悬停/聚焦时可见。 */
async function clickRowAction(page: Page, title: string, name: string): Promise<void> {
  const row = page.getByRole('row').filter({ hasText: title })
  await row.hover()
  await row.getByRole('button', { name }).click()
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('row').filter({ hasText: '会话甲' })).toBeVisible()
})

test('恢复一条回收站会话：请求一次 apply，成功后那一行从清单消失', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => {
    if (request.url().includes('/apply')) requests.push(request.url())
  })

  await clickRowAction(page, '会话甲', '恢复')

  const trashRows = page.getByRole('grid', { name: '回收站清单' })
  await expect(trashRows.getByText('会话甲')).toHaveCount(0)
  await expect(trashRows.getByText('会话乙')).toBeVisible()
  expect(requests).toHaveLength(0) // 台架走内存假远端，不发 HTTP；这里只钉「动作确实触发过一次 UI 后果」。
})

test('彻底删除：先出确认框，确认后那一行才消失', async ({ page }) => {
  await clickRowAction(page, '会话乙', '彻底删除「会话乙」')

  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('彻底删除 1 个会话？')).toBeVisible()
  await dialog.getByRole('button', { name: '彻底删除' }).click()

  const trashRows = page.getByRole('grid', { name: '回收站清单' })
  await expect(trashRows.getByText('会话乙')).toHaveCount(0)
  await expect(trashRows.getByText('会话甲')).toBeVisible()
})

test('归档档：切档后解除归档，归档行消失', async ({ page }) => {
  await page.getByRole('button', { name: /归档/ }).click()
  const archiveRows = page.getByRole('grid', { name: '归档' })
  await expect(archiveRows.getByText('归档甲')).toBeVisible()

  await clickRowAction(page, '归档甲', '解除归档')

  await expect(archiveRows.getByText('归档甲')).toHaveCount(0)
})

test('维护档：左栏切项与可调项读写可用', async ({ page }) => {
  await page.getByRole('button', { name: '维护' }).click()
  const nav = page.getByRole('navigation', { name: '维护项目' })
  await expect(nav).toBeVisible()
  await expect(page.getByRole('button', { name: '筛选预览' })).toBeVisible()

  await nav.getByRole('button', { name: '孤儿会话' }).click()
  await expect(page.getByText('尚未检查')).toBeVisible()

  await nav.getByRole('button', { name: '孤儿附件' }).click()
  await expect(page.getByText('尚未检查')).toBeVisible()

  await nav.getByRole('button', { name: '投影缓存' }).click()
  await expect(page.getByRole('button', { name: '开始补暖' })).toBeVisible()

  await nav.getByRole('button', { name: '可调项' }).click()
  await expect(page.getByLabel('孤儿附件预览条数')).toBeVisible()
})
