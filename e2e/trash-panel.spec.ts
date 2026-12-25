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

test('按条件移入：条件收进下拉浮层，回车只预览，修改条件后清除旧结果', async ({ page }) => {
  await page.getByRole('button', { name: '维护' }).click()
  const form = page.getByRole('search', { name: '按条件移入回收站' })
  const box = await form.boundingBox()
  if (box === null) throw new Error('筛选工具栏不可见')
  // 筛选工具栏默认收起成紧凑条，不占用列表高度。
  expect(box.height).toBeLessThan(120)

  const matchBtn = form.getByRole('button', { name: /^项目与会话/ })
  await matchBtn.click()
  const project = form.getByRole('textbox', { name: '项目', exact: true })
  await expect(project).toBeVisible()
  await project.fill('demo')
  const empty = page.getByText('没有符合条件的会话')
  await expect(empty).toBeHidden()
  await project.press('Enter')
  await expect(empty).toBeVisible()
  await expect(project).toBeHidden()
  await expect(page.getByRole('dialog')).toBeHidden()

  const metricsBtn = form.getByRole('button', { name: /^时间与体积/ })
  await metricsBtn.click()
  await form.getByRole('button', { name: '30 天', exact: true }).click()
  await expect(empty).toBeHidden()
  await form.getByRole('button', { name: '近 7 天', exact: true }).click()
  await expect(form.getByRole('textbox', { name: '开始日期' })).toHaveValue(/^\d{4}-\d{2}-\d{2}$/)
  await form.getByRole('button', { name: '选择日期' }).click()
  const calGrid = form.getByRole('grid', { name: '活动日期范围' })
  await expect(calGrid).toBeVisible()
  await calGrid.locator('button').first().focus()
  await page.keyboard.press('Escape')
  await expect(calGrid).toBeHidden()
  await expect(form.getByRole('button', { name: '选择日期' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(metricsBtn).toBeFocused()
  await expect(form.getByRole('button', { name: '30 天', exact: true })).toBeHidden()

  await form.getByRole('button', { name: '移除条件「闲置天数（至少） 30」' }).click()
  await expect(metricsBtn).toHaveText(/时间与体积\s*1/)
})

test('详情：键盘选择完整记录并下载 Markdown', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  await page.getByRole('button', { name: '导出 Markdown' }).press('Enter')
  await expect(page.getByRole('menuitem', { name: /仅对话/ })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: /完整记录/ })).toBeFocused()
  const download = page.waitForEvent('download')
  await page.keyboard.press('Enter')
  expect((await download).suggestedFilename()).toMatch(/\.md$/)
  await expect(page.getByRole('menu')).toBeHidden()
})

test('Agent 权限：键盘取消不会开启，全部关闭会撤销全部授权', async ({ page }) => {
  await page.getByRole('button', { name: '维护' }).click()
  await page.getByRole('button', { name: 'Agent 权限' }).click()
  const toggle = page.getByRole('switch', { name: '允许 Agent 使用会话管理工具' })
  const restore = page.getByRole('combobox', { name: '恢复' })
  const purge = page.getByRole('combobox', { name: '彻底删除' })
  await expect(toggle).not.toBeChecked()
  await expect(restore).toBeDisabled()
  await toggle.press('Space')
  await expect(page.getByRole('button', { name: '取消' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await page.getByRole('button', { name: '继续配置' }).click()
  await restore.selectOption('ask')
  await purge.selectOption('confirm')
  await expect(purge).toHaveAccessibleDescription(/never.*回收站核对/)
  await purge.selectOption('manual')
  await expect(purge).toHaveAccessibleDescription(/勾选确认后才会删除/)
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('已保存，立即生效。')).toBeVisible()
  await expect(purge).toHaveValue('manual')
  await page.getByRole('button', { name: '全部关闭' }).click()
  await expect(toggle).not.toBeChecked()
  await expect(purge).toHaveValue('deny')
  await expect(purge).toHaveAccessibleDescription('dsd_purge 不可恢复')
  await expect(restore).toHaveValue('deny')
  await expect(restore).toBeDisabled()
  await expect(page.getByRole('button', { name: '保存' })).toBeEnabled()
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

test('工作步骤可用键盘逐层打开，切换档位保留工具的查看和复制入口', async ({ page }) => {
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const group = page.getByRole('button', { name: /工作步骤.*2 步/ })
  const tool = page.getByRole('button', { name: /read_projection.*成功/ })
  const copy = page.getByRole('button', { name: '复制工具结果' })
  const mode = async (name: string) => {
    await page.getByRole('button', { name: '工作步骤展示' }).click()
    await page.getByRole('menuitemradio', { name, exact: true }).click()
  }
  await expect(group).toHaveAttribute('aria-expanded', 'false')
  await expect(tool).toHaveCount(0)
  await group.press('Enter')
  await expect(tool).toHaveAttribute('aria-expanded', 'false')
  await tool.press('Space')
  await expect(copy).toBeVisible()
  await tool.press('Space')
  await expect(copy).toHaveCount(0)
  await mode('详细')
  await expect(group).toHaveCount(0)
  await expect(tool).toBeVisible()
  await mode('完全展开')
  await expect(copy).toBeVisible()
  await mode('简洁')
  await expect(tool).toHaveCount(0)
  await expect(page.getByText(/这是一条冷会话/)).toBeVisible()
})

test('子会话列表只有一个入口，查看、关闭和返回均保留父会话的阅读位置', async ({ page }) => {
  await page.setViewportSize({ width: 1160, height: 370 })
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const trigger = page.getByRole('button', { name: /^子会话\s*2$/ })
  await expect(trigger).toBeVisible()
  const steps = page.getByRole('button', { name: /工作步骤.*2 步/ })
  const tool = page.getByRole('button', { name: /read_projection.*成功/ })
  await steps.click()
  await tool.click()
  const reader = page.locator('[data-dsh-session-delete="trash-detail"]')
  const position = () => reader.evaluate((el) => el.scrollTop)
  await reader.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  const before = await position()
  expect(before).toBeGreaterThan(0)

  await trigger.click()
  const sheet = page.getByRole('dialog', { name: '子会话' })
  await expect(sheet).toBeVisible()
  expect(await position()).toBe(before)
  await page.keyboard.press('Escape')
  await expect(sheet).toHaveCount(0)
  await expect(trigger).toBeFocused()
  expect(await position()).toBe(before)

  await trigger.click()
  await sheet.getByRole('button', { name: /检查标题回退规则/ }).click()
  await expect(sheet).toHaveCount(0)
  await expect(steps).toHaveAttribute('aria-expanded', 'false')
  await page.getByRole('button', { name: /返回父会话/ }).click()
  await expect(trigger).toBeVisible()
  await expect.poll(position).toBe(before)
  await expect(steps).toHaveAttribute('aria-expanded', 'true')
  await expect(tool).toHaveAttribute('aria-expanded', 'true')

  await page.getByRole('row').filter({ hasText: '会话乙' }).click()
  await expect(trigger).toHaveCount(0)
  await expect(steps).toHaveAttribute('aria-expanded', 'false')
  await expect.poll(position).toBe(0)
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

test('开合提问目录时标题与正文不横移，收起两侧后正文在面板中央', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const toggle = page.getByRole('button', { name: /^提问目录/ })
  const outline = page.getByRole('navigation', { name: '提问目录' })
  const title = page.locator('[data-dsh-session-delete="session-detail-head"]').getByText('会话甲', { exact: true })
  const question = page.locator('[data-block-id="block-user"]')
  const reply = page.getByText(/这是一条冷会话：宿主投影缓存/)
  const leftEdges = () =>
    Promise.all(
      [title, question, reply].map((item) => item.evaluate((el) => Math.round(el.getBoundingClientRect().left))),
    )

  await expect(outline).toBeVisible()
  const initial = await leftEdges()
  await toggle.click()
  await expect(outline).toHaveCount(0)
  expect(await leftEdges()).toEqual(initial)

  await page.getByRole('button', { name: '收起会话列表' }).click()
  await expect(page.getByRole('searchbox')).toBeHidden()
  const panel = page.locator('[data-dsh-session-delete="trash-panel"]')
  const center = (el: Element) => {
    const rect = el.getBoundingClientRect()
    return rect.x + rect.width / 2
  }
  expect(Math.abs((await question.evaluate(center)) - (await panel.evaluate(center)))).toBeLessThan(1)
  const reading = await leftEdges()
  await toggle.click()
  await expect(outline).toBeVisible()
  expect(await leftEdges()).toEqual(reading)
})

test('收起、展开和调整会话列表后，在原来的位置仍能开关提问目录', async ({ page }) => {
  await page.setViewportSize({ width: 2560, height: 1000 })
  await page.getByRole('row').filter({ hasText: '会话甲' }).click()
  const toggle = page.getByRole('button', { name: /^提问目录/ })
  const outline = page.getByRole('navigation', { name: '提问目录' })
  await expect(outline).toBeVisible()
  const box = await toggle.boundingBox()
  if (box === null) throw new Error('提问目录开关不可见')
  const clickAtStart = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)

  await page.getByRole('button', { name: '收起会话列表' }).click()
  await expect(page.getByRole('searchbox')).toBeHidden()
  await clickAtStart()
  await expect(outline).toHaveCount(0)
  await page.getByRole('button', { name: '展开会话列表' }).click()
  await clickAtStart()
  await expect(outline).toBeVisible()

  await page.getByRole('separator', { name: '调整左右分栏宽度' }).press('End')
  await expect(outline).toHaveCount(0)
  await clickAtStart()
  await expect(outline).toBeVisible()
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

test('从普通列表导入只进入多选，用户可增减勾选或直接退出', async ({ page }) => {
  await expect(page.getByRole('button', { name: '导入清单' })).toHaveCount(0)
  await page.getByRole('button', { name: '维护' }).click()
  await page.getByRole('button', { name: 'Agent 权限' }).click()
  await page.getByRole('switch', { name: '允许 Agent 使用会话管理工具' }).click()
  await page.getByRole('button', { name: '继续配置' }).click()
  await page.getByRole('combobox', { name: '彻底删除' }).selectOption('manual')
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('已保存，立即生效。')).toBeVisible()
  await page.getByRole('button', { name: '回收站', exact: true }).click()
  await page.getByRole('button', { name: '导入清单' }).click()
  const input = page.getByRole('textbox', { name: '清单码' })
  await input.fill('K7M9-X2PF')
  await input.press('Enter')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const first = page.getByRole('row').filter({ hasText: '会话甲' })
  const second = page.getByRole('row').filter({ hasText: '会话乙' })
  await expect(first).toHaveCount(0)
  await expect(second.getByRole('checkbox')).toBeChecked()
  await page.getByRole('button', { name: '显示全部' }).click()
  await expect(first).toBeVisible()
  await expect(first.getByRole('checkbox')).not.toBeChecked()
  await first.click()
  await expect(page.getByRole('button', { name: '彻底删除 2 条' })).toBeEnabled()
  await second.click()
  await expect(second.getByRole('checkbox')).not.toBeChecked()
  await page.getByRole('button', { name: '退出多选' }).click()
  await expect(page.getByRole('button', { name: '多选' })).toBeVisible()
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('清单码覆盖隐藏勾选，导入只进入多选，取消确认不会删除', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 720 })
  await page.getByRole('button', { name: '维护' }).click()
  await page.getByRole('button', { name: 'Agent 权限' }).click()
  await page.getByRole('switch', { name: '允许 Agent 使用会话管理工具' }).click()
  await page.getByRole('button', { name: '继续配置' }).click()
  await page.getByRole('combobox', { name: '彻底删除' }).selectOption('confirm')
  await page.getByRole('button', { name: '保存' }).click()
  await expect(page.getByText('已保存，立即生效。')).toBeVisible()
  await page.getByRole('button', { name: '回收站', exact: true }).click()
  await page.getByRole('button', { name: '多选' }).click()
  const first = page.getByRole('row').filter({ hasText: '会话甲' })
  const second = page.getByRole('row').filter({ hasText: '会话乙' })
  await first.click()
  await page.getByRole('searchbox').fill('乙')
  await expect(first).toHaveCount(0)
  await page.getByRole('button', { name: '导入清单' }).click()
  const input = page.getByRole('textbox', { name: '清单码' })
  await expect(input).toBeFocused()
  await input.fill('k7m9x2pf')
  await page.getByRole('button', { name: '导入并勾选' }).click()
  await expect(page.getByRole('dialog')).toContainText('将替换当前已选的 1 组')
  await page.getByRole('button', { name: '选中 1 组' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('searchbox')).toHaveValue('')
  await expect(first).toHaveCount(0)
  await expect(second.getByRole('checkbox')).toBeChecked()
  await page.getByRole('button', { name: '彻底删除 1 条' }).click()
  await expect(page.getByRole('dialog')).not.toContainText('会话甲')
  await page.keyboard.press('Escape')
  await expect(second.getByRole('checkbox')).toBeChecked()
})

test('窄屏用键盘扩选后，删除仍需确认，取消后保留勾选', async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 720 })
  const first = page.getByRole('row').filter({ hasText: '会话甲' })
  const second = page.getByRole('row').filter({ hasText: '会话乙' })
  await first.focus()
  await page.keyboard.press('x')
  await expect(first.getByRole('checkbox')).toBeChecked()
  await page.keyboard.press('Shift+ArrowDown')
  await expect(second).toBeFocused()
  await expect(second.getByRole('checkbox')).toBeChecked()
  await page.keyboard.press('Delete')
  await expect(page.getByRole('dialog')).toContainText('彻底删除 2 个会话')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('checkbox', { name: '取消全选' })).toBeChecked()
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

test('维护各页使用可用宽度，窄屏滚动权限列表时保留保存操作', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 })
  await page.getByRole('button', { name: '维护' }).click()
  const nav = page.getByRole('navigation', { name: '维护项目' })
  for (const [item, label] of [
    ['可调项', '孤儿附件预览条数'],
    ['Agent 权限', '查看回收站'],
  ] as const) {
    await nav.getByRole('button', { name: item }).click()
    const control = page.getByRole(item === '可调项' ? 'textbox' : 'combobox', { name: label, exact: true })
    await expect(control).toBeVisible()
    const rightGap = await control.evaluate((element) => window.innerWidth - element.getBoundingClientRect().right)
    expect(rightGap).toBeLessThan(120)
  }
  await page.setViewportSize({ width: 360, height: 640 })
  const permission = page.getByRole('combobox', { name: '查看回收站', exact: true })
  await expect(permission).toHaveAccessibleDescription('dsd_list')
  await page.getByRole('switch').click()
  await page.getByRole('button', { name: '继续配置' }).click()
  await permission.selectOption('ask')
  const save = page.getByRole('button', { name: '保存', exact: true })
  await expect(save).toBeInViewport({ ratio: 1 })
  await save.click()
  const tools = page.getByRole('group', { name: '按工具授权' }).getByRole('listitem')
  const list = tools.filter({ has: permission })
  const inherit = list.getByRole('button', { name: '恢复继承「查看回收站」' })
  await expect(inherit).toBeVisible()
  // 只有查看回收站被覆盖，其他工具继承。两种状态下每个工具占用同样的高度。
  await expect(tools).toHaveCount(5)
  await expect(tools.filter({ hasText: '已继承' })).toHaveCount(4)
  const heights = await tools.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().height))
  expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1)
  await permission.scrollIntoViewIfNeeded()
  await expect(list.getByText('dsd_list', { exact: true })).toBeInViewport({ ratio: 1 })
  await expect(inherit).toBeInViewport({ ratio: 1 })
  await expect(permission).toBeInViewport({ ratio: 1 })
  await inherit.click()
  await expect(permission).toHaveValue('deny')
  await page.getByRole('combobox', { name: '彻底删除' }).scrollIntoViewIfNeeded()
  await expect(save).toBeInViewport({ ratio: 1 })
  await expect(nav.getByRole('button', { name: 'Agent 权限' })).toBeInViewport()
})

test('维护档窄屏：左栏全部项目在自适应网格里，不被横向滚动截断', async ({ page }) => {
  await page.setViewportSize({ width: 680, height: 900 })
  await page.getByRole('button', { name: '维护' }).click()
  const nav = page.getByRole('navigation', { name: '维护项目' })
  for (const name of ['按条件移入回收站', '孤儿会话', '孤儿附件', '投影缓存', '可调项', 'Agent 权限']) {
    const button = nav.getByRole('button', { name, exact: true })
    await expect(button).toBeVisible()
    const box = await button.boundingBox()
    if (box === null) throw new Error(`维护项目「${name}」不可见`)
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(680)
  }
})

test.describe('手机触屏版面', () => {
  test.use({ viewport: { width: 402, height: 870 }, hasTouch: true })

  test('清单行：动作横排在行尾，不压住标题', async ({ page }) => {
    const row = page.getByRole('row').filter({ hasText: '会话甲' })
    const purge = await row.getByRole('button', { name: '彻底删除「会话甲」' }).boundingBox()
    const restore = await row.getByRole('button', { name: '恢复' }).boundingBox()
    const title = await row.getByText('会话甲', { exact: true }).boundingBox()
    if (purge === null || restore === null || title === null) throw new Error('行内动作或标题不可见')
    expect(Math.abs(purge.y - restore.y)).toBeLessThan(1)
    expect(restore.x).toBeGreaterThan(purge.x)
    expect(restore.x + restore.width).toBeLessThanOrEqual(402)
    expect(title.x + title.width).toBeLessThanOrEqual(purge.x)
  })

  test('提问目录抽屉与会话信息 / 子会话弹层在手机上铺满，并避让宿主顶栏', async ({ page }) => {
    // 模拟宿主在插件面板上方留出的顶栏带（真机是状态栏 / 悬浮控件）：面板顶缘从 0 挪到 56。
    await page.evaluate(() => {
      const root = document.getElementById('root')
      if (root === null) throw new Error('台架缺少 #root')
      root.style.boxSizing = 'border-box'
      root.style.paddingTop = '56px'
    })
    await page.getByRole('row').filter({ hasText: '会话甲' }).click()
    const toggle = page.getByRole('button', { name: /^提问目录/ })
    await expect(toggle).toBeVisible()
    await toggle.click()
    const outline = page.getByRole('navigation', { name: '提问目录' })
    await expect(outline).toBeVisible()
    const drawer = await outline.boundingBox()
    if (drawer === null) throw new Error('提问目录抽屉不可见')
    expect(drawer.x).toBeCloseTo(0, 0)
    expect(drawer.width).toBeCloseTo(402, 0)
    await toggle.click()
    await expect(outline).toHaveCount(0)

    await page.getByRole('button', { name: '会话信息' }).click()
    const dialog = page.getByRole('dialog', { name: '会话信息' })
    await expect(dialog).toBeVisible()
    const sheet = await dialog.boundingBox()
    if (sheet === null) throw new Error('会话信息弹层不可见')
    expect(sheet.y).toBeGreaterThanOrEqual(56)
    expect(sheet.x).toBeCloseTo(0, 0)
    expect(sheet.width).toBeCloseTo(402, 0)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()

    await page.getByRole('button', { name: /^子会话\s*2$/ }).click()
    const subagent = page.getByRole('dialog', { name: '子会话' })
    await expect(subagent).toBeVisible()
    const subagentSheet = await subagent.boundingBox()
    if (subagentSheet === null) throw new Error('子会话弹层不可见')
    expect(subagentSheet.y).toBeGreaterThanOrEqual(56)
    expect(subagentSheet.x).toBeCloseTo(0, 0)
    expect(subagentSheet.width).toBeCloseTo(402, 0)
  })
})
