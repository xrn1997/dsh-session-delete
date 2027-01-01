// 面板顶部的可关闭调研横幅与维护页独立入口：通过 TrashPanel 验证展示、外链属性、仅点关闭按钮才持久化隐藏及切档保持。
import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SURVEY_DISMISS_KEY, SURVEY_URL } from '../../../../src/client/features/trash/survey-banner.js'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { createFakeRemote } from '../../support/fake-remote.js'

describe('面板顶部的调研横幅', () => {
  beforeEach(() => {
    window.localStorage.removeItem(SURVEY_DISMISS_KEY)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.localStorage.removeItem(SURVEY_DISMISS_KEY)
  })

  it('展示指向腾讯问卷的新标签外链，切档仍可见', async () => {
    render(<TrashPanel deps={createFakeRemote()} />)

    const region = screen.getByRole('region', { name: '使用体验调研' })
    expect(region).toHaveTextContent('使用体验小调研：花 1 分钟帮我们改进会话回收站。')

    const link = screen.getByRole('link', { name: '填写问卷' })
    expect(link.getAttribute('href')).toBe(SURVEY_URL)
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toContain('noopener')
    expect(link.getAttribute('rel')).toContain('noreferrer')

    await screen.findByText('回收站是空的')
    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()
  })

  it('点击关闭按钮后立即隐藏，重新挂载后不再出现，维护设置导航仍保留独立入口', async () => {
    const first = render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')

    fireEvent.click(screen.getByRole('button', { name: '关闭调研提示' }))
    expect(screen.queryByRole('region', { name: '使用体验调研' })).toBeNull()
    expect(window.localStorage.getItem(SURVEY_DISMISS_KEY)).toBe('1')
    first.unmount()

    render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')
    expect(screen.queryByRole('region', { name: '使用体验调研' })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    const nav = screen.getByRole('navigation', { name: '维护项目' })
    const navButton = within(nav).getByRole('button', { name: '使用体验调研' })
    expect(navButton).not.toHaveAttribute('aria-current')

    fireEvent.click(navButton)
    expect(navButton).toHaveAttribute('aria-current', 'true')
    const pane = screen.getByText(SURVEY_URL).closest('[data-dsh-session-delete="maintenance-survey"]')
    if (!(pane instanceof HTMLElement)) throw new Error('预期渲染维护页调研栏目')
    const paneLink = within(pane).getByRole('link', { name: '填写问卷' })
    expect(paneLink.getAttribute('href')).toBe(SURVEY_URL)
    expect(paneLink.getAttribute('target')).toBe('_blank')
    expect(paneLink.getAttribute('rel')).toContain('noopener')
    expect(paneLink.getAttribute('rel')).toContain('noreferrer')
  })

  it('点击或中键点击问卷链接后不隐藏，也不写入关闭标记', async () => {
    const first = render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')

    const link = screen.getByRole('link', { name: '填写问卷' })
    fireEvent.click(link)
    fireEvent(link, new MouseEvent('auxclick', { bubbles: true, button: 1 }))

    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()
    expect(window.localStorage.getItem(SURVEY_DISMISS_KEY)).toBeNull()
    first.unmount()

    render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')
    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()
  })

  it('另一标签页写入关闭标记时同步隐藏，无关存储事件不干扰', async () => {
    render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')

    fireEvent(window, new StorageEvent('storage', { key: 'other.key', newValue: '1' }))
    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()

    window.localStorage.setItem(SURVEY_DISMISS_KEY, '1')
    fireEvent(
      window,
      new StorageEvent('storage', {
        key: SURVEY_DISMISS_KEY,
        newValue: '1',
        storageArea: window.sessionStorage,
      }),
    )
    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()

    fireEvent(
      window,
      new StorageEvent('storage', {
        key: SURVEY_DISMISS_KEY,
        newValue: '1',
        storageArea: window.localStorage,
      }),
    )
    expect(screen.queryByRole('region', { name: '使用体验调研' })).toBeNull()
  })

  it.each(['读写', '仅写入'])('localStorage %s抛错时仍正常展示，点关闭后重挂也保持隐藏', async (blocked) => {
    if (blocked === '读写')
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('blocked')
      })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })

    const first = render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')
    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '关闭调研提示' }))
    expect(screen.queryByRole('region', { name: '使用体验调研' })).toBeNull()
    first.unmount()

    render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')
    expect(screen.queryByRole('region', { name: '使用体验调研' })).toBeNull()
  })

  it('正常存储环境下关闭后卸载并清空 localStorage，重新挂载可恢复展示', async () => {
    const first = render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')

    fireEvent.click(screen.getByRole('button', { name: '关闭调研提示' }))
    expect(screen.queryByRole('region', { name: '使用体验调研' })).toBeNull()
    first.unmount()

    window.localStorage.removeItem(SURVEY_DISMISS_KEY)
    render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')
    expect(screen.getByRole('region', { name: '使用体验调研' })).toBeInTheDocument()
  })
})
