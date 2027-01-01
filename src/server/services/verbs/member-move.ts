/**
 * 成员移动：把一条（或一组）会话目录从原项目搬进回收站、再搬回去，以及围绕这一次移动的三件事——
 * 瞬态占用重试、按组的回滚 journal、离场 / 归位通告。
 *
 * 四件事为什么同一个文件：它们只服务「移动一次」这一个动作，顺序与失败面互相咬合（重试决定搬没搬成、
 * journal 决定怎么退回去、通告决定宿主列表怎么跟上）。拆成四个文件时，改一处顺序要同时翻四处。
 */

import { randomUUID } from 'node:crypto'
import { isSessionDeleteCodeError } from '../../../shared/wire.js'
import { type HostPresencePort } from '../../adapters/ports/host-port.js'
import { type PersistenceChange, type PresenceCapability } from '../../adapters/ports/presence-port.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, rollbackReason, type VerbError, verbErrorText, withRollbackFailures } from '../../errors.js'
import {
  makeEntryId,
  sessionDirOf,
  sessionDirSegmentOf,
  trashDirOf,
  trashRootOf,
  type TrashEntry,
} from '../trash/entry.js'
import { assertNoLive } from '../trash/live-admission.js'
import type { ManifestBatch } from '../trash/manifest.js'
import { integrationChanged } from '../trash/integration-changed.js'
import type { MigrationTarget } from '../trash/integrations.js'
import type { FilterMoveChecks } from './delete-groups.js'
import { checkBindings, recheckDirectory, recheckTarget } from './integration-admission.js'
import { writeProgress } from './write-progress.js'

const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

/** 只短暂等待 Windows 上可能释放的目录句柄，长时间重试会堵住后续写入。每个间隔对应一次重试。 */
export const MOVE_DIR_RETRY_DELAYS_MS = [50, 150] as const

export interface MoveDirectoryOptions {
  /** 覆盖重试间隔（测试用）；缺省 {@link MOVE_DIR_RETRY_DELAYS_MS}。 */
  readonly delaysMs?: readonly number[]
  /** 覆盖等待实现（测试用，免得真睡）；缺省 `setTimeout`。 */
  readonly sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

function isRetryableRenameError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && RETRYABLE_RENAME_CODES.has(code)
}

/** 只重试这次目录 rename。让客户端重发会重做整趟写入，把重试放进 FsPort 又会拖慢无关操作。
 *  目标冲突或跨卷时直接失败，交给上层处理回滚。 */
export async function moveDirectoryWithRetry(
  rename: (from: string, to: string) => Promise<void>,
  from: string,
  to: string,
  options: MoveDirectoryOptions = {},
): Promise<void> {
  const delays = options.delaysMs ?? MOVE_DIR_RETRY_DELAYS_MS
  const sleep = options.sleep ?? defaultSleep
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const delay = delays[attempt]
      if (delay === undefined || !isRetryableRenameError(error)) throw error
      await sleep(delay)
    }
  }
}

export interface GroupMove<M, R> {
  /** 批量移入在清册提交前保留整组日志；其他动词只在 moveGroup 内使用。 */
  readonly journals?: Journal[]
  /** 组根：先跑，`move` 收到的 `rootResult` 是 `undefined`。 */
  readonly root: M
  /** 跟随者：按序跑，每个都拿到根结果（彼此看不到对方的结果）。 */
  readonly followers: readonly M[]
  /** 属性声明：`move` 会被解构出来按序调用（实现不读 `this`），方法简写会带隐式 `this: GroupMove`。 */
  move: (member: M, rootResult: R | undefined) => Promise<{ journal: Journal; result: R }>
}

export async function moveGroup<M, R>({ root, followers, move, journals = [] }: GroupMove<M, R>): Promise<R> {
  const run = async (member: M, rootResult: R | undefined): Promise<R> => {
    const prepared = await move(member, rootResult)
    await prepared.journal.run()
    journals.push(prepared.journal)
    return prepared.result
  }
  try {
    const rootResult = await run(root, undefined)
    for (const follower of followers) await run(follower, rootResult)
    return rootResult
  } catch (error) {
    // `rollbackJournals` 永远抛出（原错误或带 `rollbackFailures` 的它）；`return` 只是让控制流收口。
    return await rollbackJournals(journals, error)
  }
}

/** 一步反向动作的结果：`restored` 只回答 `key` 所指那件写是否回到原样；同一步里的附属写失败仍进 `failures`。 */
export interface StepUndo {
  readonly restored: boolean
  readonly failures: readonly string[]
}

/** 一步的领域键。`restored(key)` 用它点名要核的那件写；收成联合，手滑写错键在编译期就报。 */
export type JournalStepKey = 'read' | 'workspace' | 'dir' | 'archive' | 'manifest'

/** 一次 undo 的汇总：失败串仍按原样合并；`restored(key)` 给动词判「成员归位 / 已移除」用。 */
export interface JournalUndo {
  readonly failures: readonly string[]
  restored(key: JournalStepKey): boolean
}

export interface JournalStep {
  /** 稳定的领域键，给 `restored(key)` 用。 */
  readonly key: JournalStepKey
  /** 这一步在做什么。失败原文按「`<label>：<原错误>`」拼。 */
  readonly label: string
  /** 做这一步。抛什么都由 journal 折成 `sessiondelete/io`（除非它自己已经是一个动词码）。 */
  run(): Promise<void>
  /** 反向动作。**`run` 成功之后**才会被登记；返回这一步退没退成与原因。 */
  undo?(): Promise<StepUndo>
  /** 这一步**自己**失败时也跑 `undo`：给"可能已经半做完"的非原子步骤用（取消归档是唯一的例子）。 */
  readonly undoOnFailure?: boolean
}

export interface Journal {
  /** 按顺序跑完。中途失败 ⇒ 已做成的按相反顺序退回，然后把原错误（带 `rollbackFailures`）抛出去。 */
  run(): Promise<void>
  /** 把**已经做成**的步骤按相反顺序退回去（整组回滚用：组里后面那个成员搬不动时叫这一句）。 */
  undo(): Promise<JournalUndo>
}

/** 已经把某个前缀做成了的 journal——`undo()` 就退那一个前缀。 */
export function createJournal(steps: readonly JournalStep[]): Journal {
  const done: JournalStep[] = []

  const undoAll = async (alsoFailing?: JournalStep): Promise<JournalUndo> => {
    const failures: string[] = []
    const restored = new Map<string, boolean>()
    const runUndo = async (step: JournalStep): Promise<void> => {
      if (step.undo === undefined) return
      const result = await step.undo()
      failures.push(...result.failures)
      restored.set(step.key, result.restored)
    }
    if (alsoFailing?.undo !== undefined) await runUndo(alsoFailing)
    for (const step of [...done].reverse()) await runUndo(step)
    return {
      failures,
      restored: (key) => restored.get(key) ?? false,
    }
  }

  return {
    async run(): Promise<void> {
      for (const step of steps) {
        try {
          await step.run()
        } catch (error) {
          const undo = await undoAll(step.undoOnFailure === true ? step : undefined)
          const base = journalFailure(step, error)
          throw undo.failures.length > 0 ? withRollbackFailures(base, undo.failures) : base
        }
        done.push(step)
      }
    },
    undo(): Promise<JournalUndo> {
      return undoAll()
    },
  }
}

/** 跑一步反向动作并把它自己的失败收成一条原因（不抛：这些失败由调用方汇总成 `rollbackFailures`）。 */
export async function attempt(label: string, run: () => Promise<unknown>): Promise<readonly string[]> {
  try {
    await run()
    return []
  } catch (error) {
    return [rollbackReason(label, error)]
  }
}

/** 一步反向动作的完整结果：主写是否回到原样 + 失败串。附属写失败只进 `failures`，不推翻 `restored`。 */
export async function stepUndo(label: string, run: () => Promise<unknown>): Promise<StepUndo> {
  const failures = await attempt(label, run)
  return { restored: failures.length === 0, failures }
}

/**
 * **组级回滚**：把已经做成的成员按相反顺序退回；某一步退不干净时把失败并进原错误的
 * `details.rollbackFailures`，绝不让原错误独走。移入回收站与恢复两个按组走的动词共用这一处。
 */
export async function rollbackJournals(journals: readonly Journal[], error: unknown): Promise<never> {
  const failures: string[] = []
  for (const journal of [...journals].reverse()) {
    const undo = await journal.undo()
    failures.push(...undo.failures)
  }
  if (failures.length > 0) throw withRollbackFailures(error, failures)
  throw error
}

/**
 * 这一步的失败形状：已经是动词码（`verbError` 的输出）就原样带，否则折成 `sessiondelete/io`。
 * 原文用 `String(error)` 而不是 `.message`——既有措辞就是这么拼的，换一种拼法上屏原文会跟着变。
 */
function journalFailure(step: JournalStep, error: unknown): VerbError {
  if (isSessionDeleteCodeError(error)) return error as VerbError
  return verbErrorText(
    'io',
    failureText('operation-failed', { cause: String(error) }),
    `${step.label}：${String(error)}`,
    error,
  )
}

/** 批量通告每多少条让出一拍：既让客户端有机会提交渲染，也不把一个几万条的通告做成一个超长任务。 */
export const ANNOUNCE_REMOVED_CHUNK = 1000

export type MemberPresenceHost = Pick<
  HostPresencePort,
  'evictLive' | 'announceRemoved' | 'announceRestored' | 'announcePersistenceChanges'
>

/** 本仓唯一盖 PresenceCapability 品牌的地方。每个分发器独享一份，批内并发共用待复查集合。 */
export function createMemberPresence(host: MemberPresenceHost): PresenceCapability {
  const changed = new Map<string, PersistenceChange>()
  const impl: Pick<PresenceCapability, Extract<keyof PresenceCapability, string>> = {
    recordPersistenceChange(sessionId, change) {
      changed.set(sessionId, change)
    },
    async flushPersistenceChanges() {
      if (changed.size === 0) return
      const removed: string[] = []
      const restored: string[] = []
      for (const [id, change] of changed) {
        if (change === 'restore') restored.push(id)
        else removed.push(id)
      }
      changed.clear()
      await host.announcePersistenceChanges(removed, restored)
    },
    async memberGone(sessionId, facts = { backInTrash: true }) {
      if (!facts.backInTrash) return
      const eviction = await host.evictLive(sessionId)
      if (eviction !== 'unknown') await host.announceRemoved(sessionId)
    },
    async evictOnly(sessionId, facts = { backInTrash: true }) {
      // 语义与 `memberGone` 的「摘活体」半格完全一致：`backInTrash:false` 时什么都不做，交回 unknown 让调用方别记通告。
      if (!facts.backInTrash) return 'unknown'
      return await host.evictLive(sessionId)
    },
    async announceRemovedMany(sessionIds) {
      let sent = 0
      for (const sessionId of sessionIds) {
        await host.announceRemoved(sessionId)
        sent += 1
        if (sent % ANNOUNCE_REMOVED_CHUNK === 0) {
          // 让出一拍（宏任务）：让客户端把刚才那批 store 变更提交成一帧，别攒成一个秒级长任务。
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0)
          })
        }
      }
    },
    async memberBack(sessionId, facts, deferred) {
      if (!facts.diskBack || !facts.workspaceBack) return
      if (deferred === undefined) await host.announceRestored([sessionId])
      else deferred.add(sessionId)
    },
    announceRestored: host.announceRestored,
  }
  // 方法已经按结构类型校验，`as` 只补品牌。
  return impl as PresenceCapability
}

/** 一次 undo 之后要发哪一条通告：`leave` = 成员已不在可见面，`return` = 已回到原可见状态。 */
export type PresenceAnnounce =
  | { readonly kind: 'leave'; readonly backInTrash: boolean }
  | { readonly kind: 'return'; readonly diskBack: boolean; readonly workspaceBack: boolean }

/** 动词给工厂的那一格：哪个成员、run 成不成功要不要补离场、undo 之后按逐步结果发哪一条。 */
export interface PresenceTail {
  readonly sessionId: string
  /** `run()` 成功后补离场通告（删除用）。省略 = run 不动在场（恢复的 run 本来就不该发东西）。
   *  `'leave-deferred'` = 只摘活体、把该通告的 id 记进 {@link goneSink}，由批尾一次发。 */
  readonly onDone?: 'leave' | 'leave-deferred'
  /** 延迟通告的收集处（`onDone: 'leave-deferred'` 时给；回滚会把本成员从中撤掉）。 */
  readonly goneSink?: Set<string>
  /** 归位也合并到批尾，避免逐条扫描宿主全表。 */
  readonly backSink?: Set<string>
  /** 这个成员在不在宿主客户端的可见面里。缺省 true（单条/旧行为）。组内子会话在宿主侧栏恒被隐藏，
   *  可传 false 省掉逐条整表重建；根会话无论是工作区内、未分组还是归档视图都可能被显示，应传 true。
   *  刚摘掉的**活体**例外：它可能以「运行中」出现在客户端，必须通告。 */
  readonly announceVisible?: boolean
  /** `undo()` 完成后按逐步结果发通告。 */
  onUndone(undo: JournalUndo): PresenceAnnounce
}

/**
 * 给一次成员移动的 journal 补上「在场那条尾巴」：run 完全成功之后离场，undo 后只有目录和工作区归属都恢复才通告归位（ADR-0005）。
 * `memberGone` 的早退与 `memberBack` 的两件齐备真值表归 `createMemberPresence`；这里只把事实原样递过去。
 */
export function withPresenceTail(presence: PresenceCapability, journal: Journal, tail: PresenceTail): Journal {
  const announce = async (undo: JournalUndo): Promise<void> => {
    const fact = tail.onUndone(undo)
    if (fact.kind === 'leave') {
      await presence.memberGone(tail.sessionId, { backInTrash: fact.backInTrash })
      return
    }
    await presence.memberBack(tail.sessionId, fact, tail.backSink)
  }
  return {
    async run(): Promise<void> {
      await journal.run()
      if (tail.onDone === 'leave') {
        await presence.memberGone(tail.sessionId)
        return
      }
      if (tail.onDone === 'leave-deferred') {
        // 上一波曾回滚的子会话可能又作为独立目标搬成。
        tail.backSink?.delete(tail.sessionId)
        const outcome = await presence.evictOnly(tail.sessionId)
        if (outcome === 'unknown') return
        // 活体一律通告；客户端列表里没有的那一行跳过（通告只换一次整表重建）。
        if (outcome === 'evicted' || tail.announceVisible !== false) tail.goneSink?.add(tail.sessionId)
      }
    },
    async undo(): Promise<JournalUndo> {
      const undo = await journal.undo()
      // 回滚回来的成员不能再出现在批尾的 removed 名单里。
      if (undo.restored('dir')) tail.goneSink?.delete(tail.sessionId)
      await announce(undo)
      return undo
    },
  }
}

/** 单条目搬入回收站的最小现场：成员、时刻、归属、复查名单与组根预取标题。 */
type EntryMoveInput = {
  readonly deletedAt: number
  /** 组根复查整组，跟随者复查自己。 */
  readonly recheckIds: readonly string[]
} & (
  | {
      readonly kind: 'ordinary'
      readonly member: { readonly sessionId: string; readonly projectDir: string }
      readonly parentEntryId?: string
      readonly prefetchedTitle?: string
      readonly confirm: Pick<FilterMoveChecks, 'recheck'> | undefined
    }
  | {
      readonly kind: 'migration'
      readonly member: MigrationTarget
      readonly stamp: string
      /** 外部副本没有宿主持久化记录。各段独立入站，不写父子关系。 */
      readonly sourceDir?: string
    }
)

/** 批级共享现场：一次批只建一次的那几件（根目录闸、清册缓冲与待通告名单）。 */
export interface EntryMoveBatch {
  readonly ensureTrashRoot?: () => Promise<void>
  readonly manifestBatch?: ManifestBatch
  readonly deferred?: { gone: Set<string>; back: Set<string> }
  onFailure?: (cause: unknown) => void
  restored?: string[]
}

export function ledgerFailure(error: unknown) {
  return verbErrorText(
    'io',
    failureText('ledger-failed', { cause: String(error) }),
    `登记回收站条目失败：${String(error)}`,
    error,
  )
}

export async function prepareTrashRoot({ fs, home, ledger }: CoreDeps) {
  if (!(await ledger.rootPresent())) await fs.ensureDir(trashRootOf(home))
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
export async function moveEntryToTrash(
  deps: CoreDeps,
  presence: PresenceCapability,
  input: EntryMoveInput,
  batch: EntryMoveBatch,
): Promise<{ entry: TrashEntry; journal: Journal }> {
  const { member, deletedAt, recheckIds } = input
  const parentEntryId = input.kind === 'ordinary' ? input.parentEntryId : undefined
  const sourceDir = input.kind === 'migration' ? input.sourceDir : undefined
  const prefetchedTitle =
    input.kind === 'ordinary' ? input.prefetchedTitle : input.member.copy ? (input.member.title ?? '') : undefined
  // 所有路径在测量后和每次 rename 前复核。迁移还必须匹配确认过的来源版本。
  const verifyBindings = async () => {
    if (input.kind === 'ordinary') await checkBindings(deps, recheckIds, 'ordinary-move')
    else if ((await checkBindings(deps, recheckIds)) !== input.stamp) throw integrationChanged()
  }
  const { ensureTrashRoot, manifestBatch, deferred } = batch
  const { sessionId, projectDir } = member
  const workspaceId = await deps.host.workspaceOf(sessionId)
  // 编码只做一次：目录与条目 id 用的是同一段（宿主目录名），不会一边编码一边不编码。
  const sessionDirName = sessionDirSegmentOf(sessionId)
  const sessionDir = sourceDir ?? sessionDirOf(projectDir, sessionDirName, deps.home)
  const wasArchived = await deps.host.isArchived(sessionId)
  const entryId = makeEntryId(deletedAt, sessionDirName)
  const trashDir = trashDirOf(entryId, deps.home)

  // 标题与字节要靠第一步读回来；条目对象先建好，那一步就地补上（`ledger.add` 是最后一件写）。
  const entry: TrashEntry = {
    id: entryId,
    generation: randomUUID(),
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
  let checkReturn: (() => Promise<void>) | undefined
  const tracksPersistence = sourceDir === undefined

  const steps: JournalStep[] = [
    {
      key: 'read',
      label: '读取会话现场失败',
      run: async () => {
        // 步骤 tick（只加观测，下同）：量现场。
        writeProgress.step('measuring')
        entry.title = prefetchedTitle ?? (await deps.host.titleOf(sessionId))
        entry.sizeBytes = await deps.fs.sizeOfDir(sessionDir)
        await verifyBindings()
        if (input.kind === 'migration') await recheckTarget(deps, input.member, workspaceId, wasArchived)
        else if (input.confirm) await input.confirm.recheck(sessionId, workspaceId)
        // 先确认回收站可用，避免离线时摘掉工作区再依赖回滚。
        await (ensureTrashRoot === undefined ? prepareTrashRoot(deps) : ensureTrashRoot())
        await assertNoLive(deps.host, recheckIds)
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
        await moveDirectoryWithRetry(
          async (from, to) => {
            // 摘工作区后和每次重试前都要复核绑定与活动。
            await verifyBindings()
            if (input.kind === 'migration') checkReturn = await recheckDirectory(deps, input.member, from, to)
            await assertNoLive(deps.host, recheckIds)
            await deps.fs.rename(from, to)
          },
          sessionDir,
          trashDir,
        )
        moved = true
        if (tracksPersistence) presence.recordPersistenceChange(sessionId, 'remove')
        try {
          // 同一步里两格是两个动作点：搬完目录后写清册行前回到 ledger。
          writeProgress.step('ledger')
          const identity = await deps.fs.dirIdentity(trashDir)
          if (identity !== undefined) entry.directoryIdentity = identity
          // 批内缓冲清册写入，单条直接落盘。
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
          moveDirectoryWithRetry(
            async (from, to) => {
              if (checkReturn) await checkReturn()
              await deps.fs.rename(from, to)
            },
            trashDir,
            sessionDir,
          ),
        )
        const failures: string[] = [...directory.failures]
        if (directory.restored) {
          moved = false
          if (tracksPersistence) presence.recordPersistenceChange(sessionId, 'restore')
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
      if (input.kind === 'migration') writeProgress.advance()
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
