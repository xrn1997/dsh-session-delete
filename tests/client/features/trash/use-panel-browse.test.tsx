import { act, renderHook } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { usePanelBrowseState } from '../../../../src/client/features/trash/use-panel-browse.js'

it('清单重读未知时保留孩子，父行消失只清一次并选中下一条', () => {
  const onChildGone = vi.fn()
  const onChildDrop = vi.fn()
  const onGone = vi.fn()
  const { result, rerender } = renderHook(
    (rows: string[] | null) =>
      usePanelBrowseState<string, string>({
        rows,
        ordered: rows ?? [],
        initialId: 'parent',
        idOf: (id) => id,
        canAutoSelect: true,
        onPick: () => {},
        childParentOf: () => 'parent',
        onChildGone,
        onChildDrop,
        onGone,
      }),
    { initialProps: ['parent', 'next'] as string[] | null },
  )
  act(() => result.current.showChild('child'))
  rerender(null)
  expect(result.current.childView).toBe('child')
  rerender(['next'])
  expect(result.current.childView).toBeNull()
  expect(result.current.selected).toBe('next')
  expect(onGone).toHaveBeenCalledExactlyOnceWith('parent')
  expect(onChildGone).toHaveBeenCalledExactlyOnceWith('child')
  expect(onChildDrop).not.toHaveBeenCalled()
})
