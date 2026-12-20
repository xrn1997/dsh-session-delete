// 多选态快捷键判定：宿主侧栏批量浮条与面板两档共用同一份意图表，修饰键、输入法组字与可编辑控件的
// 让路判据各自钉住；具体监听与动作落点不在这一层。
import { afterEach, describe, expect, it } from 'vitest'
import { isEditableTarget, selectionKeyIntent } from '../../../src/client/ui/selection-keys.js'

function key(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent('keydown', init)
}

describe('selectionKeyIntent', () => {
  it('Esc 只在无修饰键且不在组字时退出；Ctrl/⌘+A 全选、Ctrl/⌘+Enter 次动作', () => {
    expect(selectionKeyIntent(key({ key: 'Escape' }))).toBe('exit')
    expect(selectionKeyIntent(key({ key: 'Escape', ctrlKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'Escape', altKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'Escape', shiftKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'a', ctrlKey: true }))).toBe('all')
    expect(selectionKeyIntent(key({ key: 'A', metaKey: true }))).toBe('all')
    expect(selectionKeyIntent(key({ key: 'Enter', ctrlKey: true }))).toBe('alt')
    expect(selectionKeyIntent(key({ key: 'Enter', metaKey: true }))).toBe('alt')
  })

  it('Delete / Backspace 是主动作；带修饰键或组字中不触发', () => {
    expect(selectionKeyIntent(key({ key: 'Delete' }))).toBe('run')
    expect(selectionKeyIntent(key({ key: 'Backspace' }))).toBe('run')
    expect(selectionKeyIntent(key({ key: 'Backspace', metaKey: true }))).toBe('run')
    expect(selectionKeyIntent(key({ key: 'Delete', ctrlKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'Backspace', ctrlKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'Delete', shiftKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'Delete', altKey: true }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'a', ctrlKey: true, isComposing: true }))).toBeNull()
  })

  it('普通字符、单独的 Enter 与未知键不算多选快捷键', () => {
    expect(selectionKeyIntent(key({ key: 'a' }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'Enter' }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'ArrowDown' }))).toBeNull()
    expect(selectionKeyIntent(key({ key: 'x' }))).toBeNull()
  })
})

describe('isEditableTarget', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  it('文本输入、textarea、select、contenteditable 及其子节点归控件自己', () => {
    const wrap = document.createElement('div')
    wrap.innerHTML = [
      '<input id="text" type="text">',
      '<textarea id="ta"></textarea>',
      '<select id="select"></select>',
      '<div id="ce" contenteditable="true"><span id="inside">x</span></div>',
    ].join('')
    document.body.append(wrap)
    for (const id of ['text', 'ta', 'select', 'ce', 'inside']) {
      expect(isEditableTarget(document.getElementById(id))).toBe(true)
    }
  })

  it('勾选框、按钮、普通容器与非元素目标不算可编辑', () => {
    const wrap = document.createElement('div')
    wrap.innerHTML = [
      '<input id="check" type="checkbox">',
      '<input id="button" type="button">',
      '<button id="btn"></button>',
      '<div id="plain"></div>',
    ].join('')
    document.body.append(wrap)
    for (const id of ['check', 'button', 'btn', 'plain']) {
      expect(isEditableTarget(document.getElementById(id))).toBe(false)
    }
    expect(isEditableTarget(null)).toBe(false)
    expect(isEditableTarget(document)).toBe(false)
  })
})
