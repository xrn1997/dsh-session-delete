import {
  makeEntryId,
  sessionDirForId,
  sessionDirOf,
  sessionDirSegmentOf,
  trashDirOf,
  trashRootOf,
  type TrashEntry,
} from '../trash/entry.js'
import type { CoreDeps, DeleteSessionDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { attempt, createJournal, rollbackJournals, stepUndo, type Journal, type JournalStep } from './member-move.js'
import { assertNoLive } from './live-admission.js'
import { withPresenceTail } from './member-move.js'
import type { PresenceCapability } from '../../adapters/ports/presence-port.js'
import type { SubagentMember } from '../../adapters/ports/host-port.js'
import { moveDirectoryWithRetry } from './member-move.js'
import { moveGroup } from './member-move.js'
import { writeProgress } from './write-progress.js'
import type { ManifestBatch } from '../trash/manifest.js'
import type { FilterMoveChecks } from './delete-groups.js'

export interface DeleteResult {
  readonly entry: TrashEntry
  /** 这一次真的搬进回收站的成员（父 + 盘上存在的孩子）；批量层用它建同批已带走集。 */
  readonly movedSessionIds: readonly string[]
}

/** 批尾撤销时交回实际搬回去的清册 id。仍留在回收站的目录必须保留其登记。 */
export type CommitRollback = (restored: string[]) => Promise<never>

/** 批量移入回收站传入的批级预取读数：存在时跳过逐条重复问宿主，不影响准入与回滚语义。
 *  `kids` 是批级语料读的成员枚举结果；批读之后才出现的子会话不在预取里，留给 `GET /orphans`（ADR-0083）。 */
export interface DeleteSessionPrefetch {
  readonly kids?: readonly SubagentMember[]
  readonly projectDir?: string
  /** 已核对过组根目录：为 true 时即使 `projectDir` 缺席也不再回查宿主（缺失根不得重新查成存在）。 */
  readonly projectDirVerified?: boolean
  readonly title?: string
  /** 本批已核对的成员标题表（覆盖根与子会话），存在对应键时跳过重复 `titleOf`。 */
  readonly titles?: ReadonlyMap<string, string>
  /** 批内共享的回收站根建目录闸：第一次真建、之后空转；失败不缓存（下一条会再试）。 */
  readonly ensureTrashRoot?: () => Promise<void>
  /** 批内共享的清册缓冲（ADR-0087）：批量搬移把每条一次原子写收成一段一次写；单条调用传缺席。 */
  readonly manifestBatch?: ManifestBatch
  /** 清册写入失败可能晚于整组搬完，批尾再按原组撤销。 */
  readonly onCommitFailure?: (rollback: CommitRollback) => void
  /** 仅维护筛选带着确认范围。 */
  readonly confirm?: FilterMoveChecks
  /** 批内只摘活体，批尾按实际归位和离场的成员分别通告。 */
  readonly deferred?: { gone: Set<string>; back: Set<string> }
}

/** 组里的一个成员（父自己也是一个成员）。 */
interface Member {
  sessionId: string
  /** 父的由宿主的项目目录面给出；孩子的由端口随记录一起交回来（同一个 `projectKey` 算法）。 */
  projectDir: string
}

/**
 * **移入回收站**（线上动作名仍是 `delete`），**按组走**：用户点掉一条父会话时宿主把 `origin:"subagent"` / `"side"` 的孩子藏了 ⇒ 那些目录既看不见也继续占字节，
 * 所以父在盘上的孩子一起搬进来，各自一行，清册用 `parentEntryId` 记归属。
 *
 * 三段，顺序承重（成员循环与整组回滚住 `verbs/move-group.ts`）：
 * ① **先点组、先验活体**（一个字节都不写）：任一成员在跑就整组拒绝，不替用户终止活体，也不留半套；
 * ② **逐个搬**：每个成员一份 `journal`（`member-journal.ts`），搬不动时它自己退回已做成的步骤；
 * ③ **组级回滚**：某成员搬不动时把已搬进去的按相反顺序退回原处，失败照抛——不留"半组在回收站、半组在原地"。
 *
 * interface 只有**一个 id**：批量的性质与组语义都不在这里（`batch.ts` / `trash/groups.ts`）；
 * 结果带回这次真的搬走的整组（`movedSessionIds`）——内部数据，不靠回调借用动词的手。
 */
export function deleteSession(deps: DeleteSessionDeps) {
  const presence = deps.presence
  return async function deleteSession(sessionId: string, prefetched?: DeleteSessionPrefetch): Promise<DeleteResult> {
    let kids: readonly SubagentMember[]
    if (prefetched?.kids !== undefined) {
      kids = prefetched.kids
    } else {
      // 语料看不见（`available: false`）⇒ 只删父：写侧只许降级，盘上残留留给 `GET /orphans` 兜底。
      const read = await deps.host.subagentMembersOf([sessionId])
      kids = read.available ? (read.value[sessionId] ?? []) : []
    }

    const parentProjectDir = prefetched?.projectDirVerified
      ? prefetched.projectDir
      : (prefetched?.projectDir ?? (await deps.host.projectDirOf(sessionId)))
    if (parentProjectDir === undefined) {
      throw verbErrorText(
        'not-found',
        failureText('session-missing', { id: sessionId }),
        `宿主的持久化里没有这个会话：${sessionId}`,
      )
    }

    // ① 准入：父与孩子逐个查活体（判据与原文住 `verbs/live-admission.ts`）；查的是宿主报的全部孩子，
    //    **不是**后面按盘上目录筛过的 `members`——目录不在不代表它没在跑。`groupIds` 还要交给
    //    每个成员的第一拍复查：查完到这里之间，任何一个成员都可能被 resume 起来。
    const groupIds = [sessionId, ...kids.map((kid) => kid.sessionId)]
    await assertNoLive(deps.host, groupIds)

    // 父的目录必须在盘上（不在就是"账本说有、盘上没有"，按 not-found）；孩子的目录缺席**跳过它**：
    // 宿主记录与磁盘不一致是孩子的问题，不该让父删不掉。路径先编成宿主目录段，不拿原始 id 拼。
    const parentDir = sessionDirForId(parentProjectDir, sessionId, deps.home)
    if (!(await deps.fs.exists(parentDir))) {
      throw verbErrorText(
        'not-found',
        failureText('session-dir-missing', { path: parentDir }),
        `会话目录不存在：${parentDir}`,
      )
    }
    const parent: Member = { sessionId, projectDir: parentProjectDir }
    const members: Member[] = [parent]
    for (const kid of kids) {
      if (await deps.fs.exists(sessionDirForId(kid.projectDir, kid.sessionId, deps.home))) {
        members.push({ sessionId: kid.sessionId, projectDir: kid.projectDir })
      }
    }

    for (const member of members) prefetched?.confirm?.admit(member.sessionId)
    const deletedAt = deps.now()
    // 相反顺序退回去（执行的最后一件先退）；某一步退不干净时**不能**让原错误独走——
    // 客户端只看 code 会以为已经回到移入回收站前，实际半组还挂在回收站里。
    const journals: Journal[] = []
    const onCommitFailure = prefetched?.onCommitFailure
    const batch: MoveBatch = { ...prefetched }
    if (onCommitFailure !== undefined) {
      batch.onFailure = (cause) =>
        onCommitFailure((restored) => {
          batch.restored = restored
          return rollbackJournals(journals, ledgerFailure(cause))
        })
    }
    const rootEntry = await moveGroup<Member, TrashEntry>({
      journals,
      root: parent,
      followers: members.slice(1),
      move: async (member, rootResult) => {
        // 组根（父）由 interface 直接交回；跟随者拿到的根结果就是父条目，孩子用它记 `parentEntryId`。
        const parentEntryId = rootResult?.id
        // 根的第一拍复查整组（还没轮到搬的孩子也在名单里，这是提前闸）；跟随者只复查自己——
        // 根搬完后孩子还在盘上，轮到它时再查一次就够。
        const recheckIds = rootResult === undefined ? groupIds : [member.sessionId]
        const prefetchedTitle =
          prefetched?.titles?.get(member.sessionId) ?? (rootResult === undefined ? prefetched?.title : undefined)
        const move = await memberMove(
          deps,
          presence,
          {
            member,
            deletedAt,
            recheckIds,
            ...(parentEntryId === undefined ? {} : { parentEntryId }),
            ...(prefetchedTitle === undefined ? {} : { prefetchedTitle }),
          },
          batch,
        )
        return { journal: move.journal, result: move.entry }
      },
    })
    return { entry: rootEntry, movedSessionIds: members.map((member) => member.sessionId) }
  }
}

/** 一个成员的搬移现场：**每成员不同**的那几件（成员、时刻、归属、复查名单、组根预取标题）。 */
interface MemberMoveInput {
  readonly member: Member
  readonly deletedAt: number
  /** 跟随者的父条目 id；组根缺席。 */
  readonly parentEntryId?: string
  /** 这一拍要复查的活体名单（组根是整组、跟随者是自己）。 */
  readonly recheckIds: readonly string[]
  /** 组根才有：批级预取的标题，省一次宿主日志读。 */
  readonly prefetchedTitle?: string
}

/** 批级共享现场：**一次批只建一次**的那几件（根目录闸、清册缓冲和待通告名单）。
 *  单条与组内跟随者都交 `{}`——接口从十个位置参数收到两个对象，调用点不再靠参数顺序对号。 */
interface MoveBatch extends Pick<DeleteSessionPrefetch, 'ensureTrashRoot' | 'manifestBatch' | 'deferred' | 'confirm'> {
  onFailure?: (cause: unknown) => void
  restored?: string[]
}

function ledgerFailure(error: unknown) {
  return verbErrorText(
    'io',
    failureText('ledger-failed', { cause: String(error) }),
    `登记回收站条目失败：${String(error)}`,
    error,
  )
}

/**
 * 一个成员的步骤（顺序承重）：读现场 → 摘账本 → 搬目录 → 写清册行；搬完由 `memberGone` 关掉活体（session + agent）。
 * **移入回收站不碰归档**——回收站与归档是两套状态，归档只在用户自己归档过时保留。
 *
 * **已知窗口**：摘账本之后、`memberGone` 之前活体短暂无主；这是 ADR-0008 去掉归档后的已知代价。`memberGone` 不能提前到
 * 文件/清册写成功之前，否则一次失败回滚会留下"文件在、agent 已关"的半个世界。
 *
 * 每一步的反向动作都是"把这件写退回原样"；清册行是最后一件写，失败时 journal 把目录搬回去、账本挂回去；
 * 它的反向动作带闸：**回收站目录还没搬回来就不摘那一行**，留着行至少元数据还在。
 */
async function memberMove(
  deps: CoreDeps,
  presence: PresenceCapability,
  input: MemberMoveInput,
  batch: MoveBatch = {},
): Promise<{ entry: TrashEntry; journal: Journal }> {
  const { member, deletedAt, parentEntryId, recheckIds, prefetchedTitle } = input
  const { ensureTrashRoot, manifestBatch, deferred } = batch
  const { sessionId, projectDir } = member
  const workspaceId = await deps.host.workspaceOf(sessionId)
  // 编码只做一次：目录与条目 id 用的是同一段（宿主目录名），不会一边编码一边不编码。
  const sessionDirName = sessionDirSegmentOf(sessionId)
  const sessionDir = sessionDirOf(projectDir, sessionDirName, deps.home)
  const wasArchived = await deps.host.isArchived(sessionId)
  const entryId = makeEntryId(deletedAt, sessionDirName)
  const trashDir = trashDirOf(entryId, deps.home)

  // 标题与字节要靠第一步读回来；条目对象先建好，那一步就地补上（`ledger.add` 是最后一件写）。
  const entry: TrashEntry = {
    id: entryId,
    sessionId,
    projectDir,
    workspaceId: workspaceId ?? '',
    wasArchived,
    deletedAt,
    title: '',
    sizeBytes: 0,
    ...(parentEntryId === undefined ? {} : { parentEntryId }),
  }
  /** 目录真的搬进回收站了吗——决定那一步的反向动作有没有东西可退。 */
  let moved = false

  const steps: JournalStep[] = [
    {
      key: 'read',
      label: '读取会话现场失败',
      run: async () => {
        // 步骤 tick（只加观测，下同）：量现场。
        writeProgress.step('measuring')
        entry.title = prefetchedTitle ?? (await deps.host.titleOf(sessionId))
        entry.sizeBytes = await deps.fs.sizeOfDir(sessionDir)
        // 第一笔写之前的复查（计划期与首笔写前双准入）：查完到搬目录之间可能被 resume 起来；
        // 这里不通过就整组回滚，不替用户终止活体。
        await assertNoLive(deps.host, recheckIds)
        if (batch.confirm !== undefined) await batch.confirm.recheck(sessionId, workspaceId)
      },
    },
    ...(workspaceId === undefined
      ? []
      : [
          {
            key: 'workspace' as const,
            label: '摘账本失败',
            run: async () => {
              // 摘账本是「元数据写」，码归 ledger。
              writeProgress.step('ledger')
              await deps.host.detach(sessionId, workspaceId)
            },
            undo: async () =>
              moved
                ? { restored: false, failures: [] }
                : await stepUndo('账本挂回失败', () => deps.host.attach(sessionId, workspaceId, 'if-unassigned')),
          },
        ]),
    {
      // 目录与清册行合成一步：**行必须在目录搬进回收站之后写**（否则中间那段"行在、目录还在 sessions/"会被对账
      // 当幽灵行摘掉，之后目录搬进来就成了点不开的孤儿目录）。反向动作两件且有先后：**先搬回目录、再摘行**——
      // 搬不回去就留着行，元数据还在；目录一次都没搬动过时没有可退的（那时清册行也还没写）。
      key: 'dir',
      label: '移动会话目录失败',
      undoOnFailure: true,
      run: async () => {
        writeProgress.step('moving')
        await (ensureTrashRoot === undefined ? deps.fs.ensureDir(trashRootOf(deps.home)) : ensureTrashRoot())
        await moveDirectoryWithRetry(deps.fs.rename, sessionDir, trashDir)
        moved = true
        try {
          // 同一步里两格是两个动作点：搬完目录后写清册行前回到 ledger。
          writeProgress.step('ledger')
          // 批内走缓冲：一次 `/apply` 的清册写收成一段一次原子写；单条仍走整条 add。
          if (manifestBatch === undefined) await deps.ledger.add(entry)
          else await manifestBatch.add(entry, batch.onFailure)
        } catch (error) {
          // 这一句的措辞承重（既有上屏原文），所以在这里就地给动词码，不走 journal 的默认折法
          throw ledgerFailure(error)
        }
      },
      undo: async () => {
        if (!moved) return { restored: true, failures: [] }
        const directory = await stepUndo('目录搬回失败', () =>
          moveDirectoryWithRetry(deps.fs.rename, trashDir, sessionDir),
        )
        const failures: string[] = [...directory.failures]
        if (directory.restored) {
          moved = false
          // 批尾提交失败：全部分块都已结算，把真正搬回的 id 交还批量层合并摘行。
          if (batch.restored !== undefined) {
            batch.restored.push(entry.id)
            return directory
          }
          // 缓冲里还没落盘的行丢掉就等于没写过；落过盘的（或单条）才是一次真实摘除。
          failures.push(
            ...(await attempt('清册行摘除失败', () =>
              manifestBatch === undefined ? deps.ledger.remove(entry.id) : manifestBatch.discard(entry.id),
            )),
          )
        } else {
          // 目录仍在回收站，尽力以单条行保存原归属，避免下次对账只凭日志重建。
          // 组内提前回滚时本行可能还在缓冲。批尾去重会先删旧行，不能让它重写补记。
          await manifestBatch?.discard(entry.id, 'pending-only')
          failures.push(...(await attempt('清册行补记失败', () => deps.ledger.add(entry))))
        }
        // 键是 `dir`：目录回来就算归位；清册行是附属写，失败只进 failures（客户端仍要收到 added）。
        return { restored: directory.restored, failures }
      },
    },
  ]

  const journal = createJournal(steps)
  // 只有正常完成才发 finishing。异常时按回滚后的实际目录位置决定是否仍需摘活体。
  const observed: Journal = {
    async run() {
      try {
        await journal.run()
      } catch (error) {
        // 单条登记和搬回都失败时，正常在场尾不会运行，目录却已经留在回收站。
        if (moved) await presence.memberGone(sessionId)
        throw error
      }
      writeProgress.step('finishing')
    },
    undo: () => journal.undo(),
  }
  return {
    entry,
    journal: withPresenceTail(presence, observed, {
      sessionId,
      // 搬完之后才把「离开可见面」补上：摘活体与如实通告都不抛，且只在完全搬成之后有意义。
      // 批量搬移把通告攒到批尾一次发：宿主客户端每收一条 removed 就整表重建一次。
      onDone: deferred === undefined ? 'leave' : 'leave-deferred',
      ...(deferred === undefined ? {} : { goneSink: deferred.gone, backSink: deferred.back }),
      // 组根可能出现在宿主侧栏：有工作区的、未分组的、归档视图里的都算。只有随父一起搬走的
      // 子会话在宿主侧栏里恒被隐藏，批尾可以不逐条发 removed。
      announceVisible: parentEntryId === undefined,
      /** 组级回滚按目录与账本的实际结果通告归位，撤销尚未发出的离场通告。 */
      onUndone: (undo) => ({
        kind: 'return',
        diskBack: undo.restored('dir'),
        workspaceBack: workspaceId === undefined ? true : undo.restored('workspace'),
      }),
    }),
  }
}
