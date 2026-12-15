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

test('恢复一条回收站会话：动作成功后那一行从清单消失', async ({ page }) => {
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

test('每条消息可复制：真实剪贴板拿到原文', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()

  const assistantSentence =
    '这是一条冷会话：宿主投影缓存里还没有当前代的记录。到「维护 → 投影缓存」手动补暖后，标题就会回填。'
  const assistantText = `${assistantSentence}\n\n\`\`\`ts\nconst answer = 42\n\`\`\``
  await page.getByText(assistantSentence).hover()
  await page.getByRole('button', { name: '复制助手这条消息' }).click()
  await expect(page.getByText('已复制')).toBeVisible()

  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(assistantText)
})

test('围栏代码块可复制：真实剪贴板拿到这一块的原文', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()

  const codeBlock = page.locator('[data-dsh-session-delete="detail-code"]').first()
  const codeChip = codeBlock.locator('[data-dsh-session-delete="detail-copy"]')
  await expect(codeChip).toHaveCSS('opacity', '0')

  await codeBlock.hover()
  await expect(codeChip).toHaveCSS('opacity', '1')
  await page.getByRole('button', { name: '复制代码' }).click()
  await expect(page.getByText('已复制')).toBeVisible()

  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('const answer = 42')
})

test('提问目录：点一条还没加载的提问，补页后落到那句并成为当前条', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const outline = page.getByRole('navigation', { name: '提问目录' })
  await expect(outline).toBeVisible()

  // 打开详情时第一句已经在眼前：目录默认把它认成当前条，而不是一条也不亮。
  await expect(outline.locator('[data-prompt-id="block-user"]')).toHaveAttribute('aria-current', 'true')

  const second = outline.locator('[data-prompt-id="prompt-2"]')
  await expect(second).toHaveAttribute('data-loaded', 'false')
  await second.click()

  // 补页落地后：那句进正文、目录把它认成当前条（aria-current），第一条让位。
  await expect(outline.locator('[data-prompt-id="prompt-2"]')).toHaveAttribute('aria-current', 'true')
  await expect(outline.locator('[data-prompt-id="block-user"]')).not.toHaveAttribute('aria-current', 'true')
  await expect(
    page.locator('[data-dsh-session-delete="trash-detail"]').getByText('详情页和列表用的是同一份投影吗'),
  ).toBeVisible()
})
