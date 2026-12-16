import { expect, test, type Page } from '@playwright/test'

/** 一条清单行的动作按钮：行在宽档是 `role=row`，动作排默认只在悬停/聚焦时可见。 */
async function clickRowAction(page: Page, title: string, name: string): Promise<void> {
  const row = page.getByRole('row').filter({ hasText: title })
  await row.hover()
  await row.getByRole('button', { name }).click()
}

// Windows 剪贴板可能把 LF 转为 CRLF。只在读回时适配 CRLF，孤立 CR、空行与首尾空白仍要精确匹配。
function readClipboard(page: Page): Promise<string> {
  return page.evaluate(async () => (await navigator.clipboard.readText()).replace(/\r\n/g, '\n'))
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
  // 左栏按用途分组，每个项目带短提示与状态；长说明留作悬停 title 与右栏头部。
  await expect(nav.getByText('批量操作')).toBeVisible()
  await expect(nav.getByText('检查与清理')).toBeVisible()
  await expect(nav.getByText('设置')).toBeVisible()
  await expect(nav.getByText('缺少父会话的子会话')).toBeVisible()
  await expect(nav.getByText('未检查', { exact: true })).toHaveCount(3)
  await expect(nav.getByText('未筛选', { exact: true })).toBeVisible()

  await nav.getByRole('button', { name: '孤儿会话' }).click()
  await expect(page.getByText('尚未检查')).toBeVisible()

  await nav.getByRole('button', { name: '孤儿附件' }).click()
  await expect(page.getByText('尚未检查')).toBeVisible()

  await nav.getByRole('button', { name: '投影缓存' }).click()
  await expect(page.getByRole('button', { name: '开始补暖' })).toBeVisible()

  await nav.getByRole('button', { name: '可调项' }).click()
  await expect(page.getByLabel('孤儿附件预览条数')).toBeVisible()
})

test('宽屏收起清单后仍可阅读同一条会话，宿主搜索键不展开清单', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const message = page.getByText(/这是一条冷会话：宿主投影缓存/)
  await expect(message).toBeVisible()
  await page.getByRole('button', { name: '收起会话列表' }).click()
  await expect(page.getByRole('searchbox')).toBeHidden()
  await expect(message).toBeVisible()
  await page.keyboard.press('Control+Alt+k')
  await expect(page.getByRole('searchbox')).toBeHidden()
  await page.getByRole('button', { name: '展开会话列表' }).click()
  await expect(page.getByRole('searchbox')).toBeVisible()
  await expect(message).toBeVisible()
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

  await expect.poll(() => readClipboard(page)).toBe(assistantText)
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

  await expect.poll(() => readClipboard(page)).toBe('const answer = 42')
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

test('行内动作：彻底删除在恢复上方，纵向叠在行右', async ({ page }) => {
  const row = page.getByRole('row').filter({ hasText: '会话甲' })
  await row.hover()
  const purge = await row.getByRole('button', { name: '彻底删除「会话甲」' }).boundingBox()
  const restore = await row.getByRole('button', { name: '恢复' }).boundingBox()
  if (purge === null || restore === null) throw new Error('行内动作按钮不可见')
  expect(purge.y).toBeLessThan(restore.y)
  expect(purge.x).toBeCloseTo(restore.x, 0)
})

test('详情：会话信息收进弹层，Esc 可关', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const open = page.getByRole('button', { name: '会话信息' })
  await expect(open).toBeVisible()
  // 七行属性与计量不在正文首屏。
  await expect(page.getByText('回收站目录')).toHaveCount(0)
  await expect(page.getByText('工具调用')).toHaveCount(0)
  await open.click()
  const dialog = page.getByRole('dialog', { name: '会话信息' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('回收站目录')).toBeVisible()
  await expect(dialog.getByText('工具调用')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('提问目录：展开与收起是同一颗开关，位置不换', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const outline = page.getByRole('navigation', { name: '提问目录' })
  await expect(outline).toBeVisible()
  const toggle = page.getByRole('button', { name: /提问目录/ })
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const before = await toggle.boundingBox()
  await toggle.click()
  await expect(outline).toHaveCount(0)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  const after = await toggle.boundingBox()
  if (before === null || after === null) throw new Error('提问目录开关不可见')
  expect(Math.abs(after.x - before.x)).toBeLessThan(1)
  expect(Math.abs(after.y - before.y)).toBeLessThan(1)
  expect(after.width).toBe(before.width)
  expect(after.height).toBe(before.height)
  await toggle.click()
  await expect(outline).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
})

test('窄档提问目录：抽屉不盖住标题区，同一颗开关可再点收起', async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 900 })
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const toggle = page.getByRole('button', { name: /^提问目录/ })
  await expect(toggle).toBeVisible()
  await toggle.click()
  const outline = page.getByRole('navigation', { name: '提问目录' })
  await expect(outline).toBeVisible()
  // 抽屉从标题区下方开始：标题区的同一颗开关不被盖住，再点即收起。
  await toggle.click()
  await expect(outline).toHaveCount(0)
})

test('多选态：行首勾选框与标题留出间距', async ({ page }) => {
  await page.getByRole('button', { name: '多选' }).click()
  const row = page.getByRole('row').filter({ hasText: '会话甲' })
  const box = await row.getByRole('checkbox').boundingBox()
  const title = await row.getByText('会话甲', { exact: true }).boundingBox()
  if (box === null || title === null) throw new Error('勾选框或标题不可见')
  expect(title.x - (box.x + box.width)).toBeGreaterThanOrEqual(4)
})

test('多选态保留检索框：只留命中行，勾选跨检索保留', async ({ page }) => {
  await page.getByRole('button', { name: '多选' }).click()
  const box = page.getByRole('searchbox')
  await expect(box).toBeVisible()
  await expect(page.locator('[data-dsh-session-delete="search-results"]')).toHaveCount(0)
  await box.fill('乙')
  await expect(page.getByRole('row').filter({ hasText: '会话乙' })).toHaveCount(1)
  await expect(page.getByRole('row').filter({ hasText: '会话甲' })).toHaveCount(0)
  await page.getByRole('row').filter({ hasText: '会话乙' }).click()
  await expect(page.getByRole('button', { name: '恢复 1 条' })).toBeVisible()
  await box.fill('')
  await expect(page.getByRole('row').filter({ hasText: '会话甲' })).toHaveCount(1)
  await expect(page.getByRole('row').filter({ hasText: '会话乙' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('row').filter({ hasText: '会话甲' })).toHaveAttribute('aria-selected', 'false')
  await expect(box).toHaveValue('')
})

test('维护档窄屏：左栏全部项目在自适应网格里，不被横向滚动截断', async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 900 })
  await page.getByRole('button', { name: '维护' }).click()
  const nav = page.getByRole('navigation', { name: '维护项目' })
  const buttons = nav.getByRole('button')
  await expect(buttons).toHaveCount(5)
  for (let index = 0; index < (await buttons.count()); index += 1) {
    const box = await buttons.nth(index).boundingBox()
    if (box === null) throw new Error(`第 ${index + 1} 个维护项目按钮不可见`)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(680)
  }
  await expect(nav.getByRole('button', { name: '按条件移入回收站' })).toBeVisible()
  await expect(nav.getByRole('button', { name: '可调项' })).toBeVisible()
})
