import { describe, expect, it } from 'vitest'
import {
  makeEntryId,
  parseEntryId,
  sessionDirOf,
  sessionIdCandidatesOfTrashDirName,
  trashDirOf,
} from '../../../../src/server/services/trash/entry.js'
import { encodeSessionSegment } from '../../../../src/shared/session-path.js'
import type { TrashEntry } from '../../../../src/server/services/trash/entry.js'
import { forAll } from '../../../support/prng.js'

const HOME = 'C:/Users/x/.dsh'

describe('条目命名', () => {
  it('id = 可排序时间戳 + 会话目录段，段原样保留（v4 带 session- 前缀）', () => {
    const id = makeEntryId(Date.UTC(2026, 8, 30, 13, 5, 0), 'session-f13e7fa3-b827-888a225c45fb')
    expect(id).toBe('20260930T130500Z-session-f13e7fa3-b827-888a225c45fb')
    expect(parseEntryId(id).sessionDirName).toBe('session-f13e7fa3-b827-888a225c45fb')
    // 时间戳要真的解回删除时刻（面板按它排序/显示），不是夹带 NaN 混过去
    expect(parseEntryId(id).deletedAt).toBe(Date.UTC(2026, 8, 30, 13, 5, 0))
  })

  it('v3 目录段无前缀，同样原样保留', () => {
    const id = makeEntryId(Date.UTC(2026, 8, 30, 13, 5, 0), '02b60f41-c2dd-4595-b76f-528e40ae044e')
    expect(parseEntryId(id).sessionDirName).toBe('02b60f41-c2dd-4595-b76f-528e40ae044e')
  })

  it('不是本函数产出的 id 或非法日历日期一律抛错，不返回半截/溢出结果', () => {
    for (const bad of [
      '',
      'nope',
      '20260930T130500Z',
      '2026-09-30T13:05:00Z-session-abc',
      '20269999T999999Z-session-abc',
      '20260230T120000Z-session-abc',
      '20260001T000000Z-session-abc',
    ]) {
      expect(() => parseEntryId(bad)).toThrow(/bad entry id/)
    }
  })

  it('makeEntryId / parseEntryId 随机秒级时间戳往返恒等（属性测试）', () => {
    forAll(0xe174, 80, (rng) => {
      const sec = rng.int(946_684_800, 4_102_444_800) // 2000..2100
      const seg = `session-${rng.string('abcdefghijklmnopqrstuvwxyz0123456789_-', 4, 24)}`
      const id = makeEntryId(sec * 1000, seg)
      expect(parseEntryId(id)).toEqual({ deletedAt: sec * 1000, sessionDirName: seg })
    })
  })

  it('路径：本体在 sessions/<项目>/<目录段>，回收站在 session-trash/<id>', () => {
    expect(sessionDirOf('--C-develop-GitHub-dsh-ebook--', 'session-abc', HOME)).toBe(
      'C:/Users/x/.dsh/sessions/--C-develop-GitHub-dsh-ebook--/session-abc',
    )
    expect(trashDirOf('20260930T130500Z-session-abc', HOME)).toBe(
      'C:/Users/x/.dsh/session-trash/20260930T130500Z-session-abc',
    )
  })

  it('破坏性路径只接受单段：非单段 id/项目名一律拒绝，空 sessionDirName 仍可用于项目根', () => {
    const badSegments = ['..', '.', '../x', 'a/b', 'a\\b', 'x\0y', '']
    for (const bad of badSegments) {
      expect(() => sessionDirOf(bad, 'session-abc', HOME)).toThrow()
      expect(() => trashDirOf(bad, HOME)).toThrow()
      if (bad !== '') expect(() => sessionDirOf('--p--', bad, HOME)).toThrow(/不是单段/)
    }
    expect(sessionDirOf('--p--', '', HOME)).toBe('C:/Users/x/.dsh/sessions/--p--/')
  })
})

describe('回收站目录名的保护面候选', () => {
  it('历史原始目录名含字面转义串 ⇒ 原始 id 与解码后的 id 都算候选', () => {
    const legacy = makeEntryId(Date.UTC(2026, 8, 30, 13, 5, 0), 'session-a~0041')
    expect(sessionIdCandidatesOfTrashDirName(legacy)).toEqual(['session-a~0041', 'session-aA'])
  })

  it('新版编码目录段 ⇒ 原始段与解码回的真实 id 都算候选', () => {
    const encoded = encodeSessionSegment('session-a~b')
    expect(encoded).toBe('session-a~007Eb')
    expect(sessionIdCandidatesOfTrashDirName(makeEntryId(1, encoded))).toEqual(['session-a~007Eb', 'session-a~b'])
  })

  it('普通目录段不含转义 ⇒ 只有一个候选（去重）', () => {
    expect(sessionIdCandidatesOfTrashDirName(makeEntryId(1, 'session-plain'))).toEqual(['session-plain'])
  })

  it('认不出的名字 / 带分隔符的段 ⇒ 空表', () => {
    expect(sessionIdCandidatesOfTrashDirName('backup')).toEqual([])
    expect(sessionIdCandidatesOfTrashDirName(makeEntryId(1, 'a/b'))).toEqual([])
  })
})

/** 夹具标注 `TrashEntry`：字段缺一个 `pnpm typecheck` 即红（这里是**类型层面**的约束）。
 *  title / sizeBytes 的运行时契约钉在 `tests/server/services/trash/manifest.test.ts` 的 `add`/`list` 上。
 *  最后一条往返断言是**产品契约**：`恢复` 走的就是 `parseEntryId(entry.id).sessionDirName`
 *  与这里的 `deletedAt`（见 `src/server/services/verbs/restore-session.ts`），所以 id 编码坏了会真红。 */
const base: TrashEntry = {
  id: makeEntryId(Date.UTC(2026, 8, 30, 13, 5, 0), 'session-abc'),
  sessionId: 'abc',
  projectDir: '--C-develop-GitHub-dsh-ebook--',
  workspaceId: 'ws-1',
  wasArchived: false,
  deletedAt: Date.UTC(2026, 8, 30, 13, 5, 0),
  title: '会话标题',
  sizeBytes: 4096,
}

describe('条目形状', () => {
  it('id 编码的时间戳与记录里的 deletedAt 自洽（往返）', () => {
    expect(parseEntryId(base.id).deletedAt).toBe(base.deletedAt)
  })
})
