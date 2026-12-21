/**
 * 回收站单条详情的读路：寻址只认清册，整本读日志并交给折叠核心。
 */
import { entryWire, trashDirOf, type TrashEntry } from './entry.js'
import {
  MAX_SESSION_LOG_BYTES,
  pickSessionLog,
  readWholeSessionLog,
  walkSessionLog,
  type SessionRecord,
} from '../log/session-log.js'
import { bareSessionId } from '../domain/closure.js'
import { visibleGroups } from './groups.js'
import { failureText, trashEmpty, verbErrorText } from '../../errors.js'
import { childDisplayNameOf, createDetailFold } from './detail-fold.js'
import { DEFAULT_LIMITS, type DetailDeps, type DetailLimits, type TrashDetail } from './detail-blocks.js'
import { summarizeSubagents } from './detail-summary.js'
import type { TrashEntryWire } from '../../../shared/wire.js'

export function readTrashDetail(deps: DetailDeps, limits: DetailLimits = DEFAULT_LIMITS) {
  return async function readTrashDetail(entryId: string, before?: number): Promise<TrashDetail> {
    const all = await deps.rows()
    const record: TrashEntry | undefined = all.find((e) => e.id === entryId)
    if (record === undefined) throw trashEmpty(entryId)

    const dir = trashDirOf(record.id, deps.home)
    if (!(await deps.fs.exists(dir))) {
      throw verbErrorText('io', failureText('trash-dir-missing', { path: dir }), `回收站目录不在：${dir}`)
    }
    const names = await deps.fs.listFiles(dir)
    const logName = pickSessionLog(names)
    if (logName === undefined) {
      throw verbErrorText(
        'io',
        failureText('log-unreadable', { cause: dir }),
        `回收站目录里没有会话日志：${dir}（里面有：${names.join(', ') || '空目录'}）`,
      )
    }

    const logPath = `${dir}/${logName}`
    // 整本读取（含大小闸）归 `readWholeSessionLog`；这里只把三种失败翻成各自的 io 原文。
    const read = await readWholeSessionLog(deps.fs, logPath)
    if (!read.ok) {
      if (read.kind === 'too-large') {
        throw verbErrorText(
          'io',
          failureText('log-too-large', { bytes: read.size, max: MAX_SESSION_LOG_BYTES }),
          `会话日志 ${read.size} 字节超过整本读取上限 ${MAX_SESSION_LOG_BYTES} 字节：${logPath}`,
        )
      }
      if (read.stage === 'stat') {
        throw verbErrorText(
          'io',
          failureText('log-unreadable', { cause: String(read.cause) }),
          `读取会话日志大小失败：${String(read.cause)}`,
          read.cause,
        )
      }
      throw verbErrorText(
        'io',
        failureText('log-unreadable', { cause: String(read.cause) }),
        `读会话日志失败：${String(read.cause)}`,
        read.cause,
      )
    }
    const raw = read.raw

    const fold = createDetailFold(limits, before)
    /** 子会话的显示名（bare id → label）：父日志的 `subagent/catalog` 事件逐孩子记着委派时的 `description`（与宿主工作中同名）。
     *  清册标题是删除那一刻的快照，起错名的存量条目靠它兜。登记住这里、不住折叠核心：它只服务回收站子会话段。 */
    const subagentLabels = new Map<string, string>()

    // 解压或帧边界一旦不对，**整条判失败**：半截正文比"读不出来"更坏（用户会照着它决定删不删）
    try {
      // 详情是整本折、不早停、不容忍截断尾巴：与检索同一条逐帧 walker。
      walkSessionLog(raw, (r: SessionRecord) => {
        if (r.type === 'subagent/catalog') {
          const data = (r.data ?? {}) as Record<string, unknown>
          const childId = data.childId
          const label = data.label
          if (typeof childId === 'string' && childId !== '' && typeof label === 'string' && label !== '') {
            subagentLabels.set(bareSessionId(childId), label)
          }
          // 不在这里 `return`：折叠核心对该 type 不建块，但 `add` 会推进 `lastActivity`——归档详情走同一个 `add`，两档的「日志末条」口径必须一致（ADR-0060）。
        }
        fold.add(r)
      })
    } catch (error) {
      throw verbErrorText(
        'io',
        failureText('log-unreadable', { cause: error instanceof Error ? error.message : String(error) }),
        error instanceof Error ? `读回收站日志失败：${error.message}` : `读回收站日志失败：${String(error)}`,
        error,
      )
    }

    const detail: TrashDetail = { entryId: record.id, ...fold.finish() }

    // 子会话摘要：只列**折进这一条**的孩子——折的判据复用 `visibleGroups`，不在这里另写一份「parentEntryId 指向谁」。
    // 父行不在、或自己也是孩子时，下一代接不住、自己占清单行；详情不重复给它们开入口。
    // 翻页（`before !== undefined`）只取正文块与游标：客户端合并时丢弃其余字段，不重复装配子会话摘要。
    const kids =
      before === undefined ? (visibleGroups(all).find((group) => group.root.id === record.id)?.kids ?? []) : []
    if (kids.length > 0) {
      // 条数闸、总数出线与合计出线归本文件的摘要判据：这里只交「孩子总数 + 全量合计 / 缺席计数」。
      // 清册每行都记着删除那一刻的目录字节（必填）⇒ 合计恒出线、缺席计数恒 0。
      const summary = summarizeSubagents({
        count: kids.length,
        limit: limits.subagents,
        sizes: { sum: kids.reduce((sum, kid) => sum + kid.sizeBytes, 0), missing: 0 },
      })
      // 行 = `entryWire`（清册事实，与 `/list` 同一份投影）+ 可选 label（日志里读出来的显示名兜底，两份来源不同、不混在 `entryWire` 里——它只搬清册里真有的事实）。
      // 没有 catalog 登记、标题又和父/兄弟撞名的 fork 孩子：它没有 descriptor label，但自己的日志标题就是工作里的名字（旧判据折进来的那条就是这么起错名的）。
      // 只读这类行——`session-` 前缀是宿主普通/fork 会话的 id 形状，subagent 孩子是裸 UUID；不逐条读 200 个子会话日志。
      // 读法是**串行**，不是并发：旧判据折进来的 fork 组里，孩子标题往往整组都是父标题（正是这一支要修的存量），`ambiguous` 会同时命中整组。
      // 并发读会把最多 200 份整条日志一起压进内存（每份先 readFile 再逐帧解压），而日志大小没有上限；串行只压一份，常见组（0～2 条命中）与并发没有可感差别。
      const titleCounts = new Map<string, number>()
      for (const kid of kids) titleCounts.set(kid.title, (titleCounts.get(kid.title) ?? 0) + 1)
      const ambiguous = (kid: TrashEntry): boolean =>
        kid.title === '' || kid.title === record.title || (titleCounts.get(kid.title) ?? 0) > 1
      const listed: TrashEntryWire[] = []
      for (const kid of kids.slice(0, summary.displayed)) {
        const label = subagentLabels.get(bareSessionId(kid.sessionId))
        if (label !== undefined) {
          listed.push({ ...entryWire(kid), label })
          continue
        }
        if (!kid.sessionId.startsWith('session-') || !ambiguous(kid)) {
          listed.push(entryWire(kid))
          continue
        }
        const own = await childDisplayNameOf(deps, kid)
        listed.push(own === undefined || own === kid.title ? entryWire(kid) : { ...entryWire(kid), label: own })
      }
      detail.subagents = listed
      // 合计按**全部**孩子算（ADR-0064）：摘要条报的是清册大小合计，不是已列前 N 条的和；清册大小必填 ⇒ 这一格恒出线。
      detail.subagentsSizeBytes = summary.sizeBytes
      // 超闸只报「前 N 条 + 总数」，不静默截断：整组仍按整组释放，删前核对的合计由确认框念。
      if (summary.total !== undefined) detail.subagentsTotal = summary.total
    }
    return detail
  }
}

/* ------------------------------------------------------------------ *
 * 显示名：描述符 / 日志标题 / 子代理 label 的取名口径
 * ------------------------------------------------------------------ */
