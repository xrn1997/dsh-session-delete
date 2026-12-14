// 面板头最右的「问题反馈」入口：面板级行为——它是指向新建 issue 页的链接、新标签页打开，
// 文案走词典，且不属于某一档的视图（切档不卸载）。
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { TrashPanel } from '../../../../src/client/features/trash/trash-panel.js'
import { createFakeRemote } from '../../support/fake-remote.js'

const ISSUE_URL = 'https://github.com/xrn1997/dsh-session-delete/issues/new/choose'

describe('面板头的问题反馈入口', () => {
  it('是指向新建 issue 页的链接，新标签页打开', async () => {
    render(<TrashPanel deps={createFakeRemote()} />)

    const issue = screen.getByRole('link', { name: '问题反馈' })
    expect(issue.getAttribute('href')).toBe(ISSUE_URL)
    expect(issue.getAttribute('target')).toBe('_blank')
    expect(issue.getAttribute('rel')).toContain('noopener')
    expect(issue.getAttribute('rel')).toContain('noreferrer')
    await screen.findByText('回收站是空的')
  })

  it('文案走 t，不在组件里写死', async () => {
    render(<TrashPanel deps={createFakeRemote()} t={(key) => (key === 'panel.issue' ? 'Report an issue' : key)} />)

    expect(screen.getByRole('link', { name: 'Report an issue' }).getAttribute('href')).toBe(ISSUE_URL)
    await screen.findByText('trash.empty.title')
  })

  it('切到维护档后仍在（属于面板头，不是某一档的内容）', async () => {
    render(<TrashPanel deps={createFakeRemote()} />)
    await screen.findByText('回收站是空的')

    fireEvent.click(screen.getByRole('button', { name: '维护' }))
    expect(screen.getByRole('link', { name: '问题反馈' })).toBeInTheDocument()
  })
})
