/**
 * 外部会话是从宿主整目录搬走的原日志。只认固定深度与日志头，不读第三方清册、
 * 投影、导出件或冷归档附件。列表只取头；附件证明须读整本且在宿主扫描后复核。
 */
import { join } from 'node:path'
import { INTEGRATION_CATALOG, type IntegrationProvider } from '../../../shared/integration-catalog.js'
import { failureText, verbErrorText } from '../../errors.js'
import type { SessionRecord } from '../log/session-log.js'
import { bareSessionId } from '../domain/closure.js'
import { mapLimit } from '../domain/map-limit.js'
import { addEventAttachmentRefs, emptyAttachmentRefSets, type AttachmentRefSets } from './attachment-refs.js'
import { ExternalLog, readRecords, readSessionHeaderId, sessionLogIn } from './external-log.js'
import { ExternalFiles, externalRootStat, UnsupportedExternalLayout } from './external-files.js'
import { addLedgerReferences } from './external-ledger.js'

export interface ExternalSource {
  id: IntegrationProvider
  label: string
  status: 'ok' | 'unreadable' | 'unsupported'
  sessionIds: string[]
  logs: ExternalLog[]
}

const SOURCES = [
  { id: 'dsh-bot-recovery', root: 'dsh-bot-session-recovery', layout: 'fingerprint' },
  { id: 'dsh-qingzhou', root: 'sessions-archive', layout: 'workspace' },
] as const
type Source = (typeof SOURCES)[number]

/** 能力探测只查登记根的存在性。权限错误留给手动检查诊断。 */
export async function probeExternalSessions(home: string): Promise<IntegrationProvider[]> {
  const detected: IntegrationProvider[] = []
  for (const source of SOURCES) {
    try {
      if ((await externalRootStat(join(home, source.root))) !== undefined) detected.push(source.id)
    } catch {
      detected.push(source.id)
    }
  }
  return detected
}

type ReportIssue = (reason: unknown) => void

async function* subdirectories(files: ExternalFiles, path: string, issue: ReportIssue, archiveRoot = false) {
  for await (const entry of files.children(path)) {
    if (archiveRoot && (entry.name === '_assets' || entry.name === '_projcache')) continue
    if (entry.isFile() && !entry.name.startsWith('session.')) continue
    if (!entry.isDirectory()) {
      issue(new UnsupportedExternalLayout())
      continue
    }
    yield entry.name
  }
}

async function* sessionDirs(files: ExternalFiles, root: string, layout: Source['layout'], issue: ReportIssue) {
  for await (const name of subdirectories(files, root, issue, layout === 'workspace')) {
    try {
      if (layout === 'fingerprint' && !/^[a-f0-9]{64}$/u.test(name)) throw new UnsupportedExternalLayout()
      const parent = await files.observe(root, name, 'directory', true)
      let seen = false
      for await (const segment of subdirectories(files, parent, issue)) {
        // DSH-Bot 先预留空目录，一份恢复指纹只对应一个会话。多份仍可单独预览，但不能认领。
        if (seen && layout === 'fingerprint') issue(new UnsupportedExternalLayout())
        seen = true
        yield { parent, segment, parentName: name }
      }
    } catch (error) {
      issue(error)
    }
  }
}

async function readSource(
  home: string,
  source: Source,
  files: ExternalFiles,
  mode: 'report' | 'presence' | AttachmentRefSets,
): Promise<ExternalSource | undefined> {
  const { id } = source
  const { label } = INTEGRATION_CATALOG[id]
  let status: ExternalSource['status'] = 'ok'
  // 列表可保留已验证的兄弟会话。存在性与附件证明仍要求每一份都能核实。
  const issue = (error: unknown) => {
    if (mode !== 'report') throw error
    // 同一来源既有不支持的布局又有读错误时，结果不随并发完成顺序变化。
    if (status !== 'unreadable') status = error instanceof UnsupportedExternalLayout ? 'unsupported' : 'unreadable'
  }
  const logs: ExternalLog[] = []
  const sessionIds: string[] = []
  try {
    const root = await files.root(home, source.root)
    if (root === undefined) return undefined
    // 先列目录（受 ExternalFiles 的条目上限约束），再与宿主引用扫描一样至多同时读四本日志。
    // mapLimit 等所有在读句柄收尾后才返回，后面的身份复核覆盖整批。
    const dirs = []
    for await (const dir of sessionDirs(files, root, source.layout, issue)) dirs.push(dir)
    await mapLimit(
      dirs,
      4,
      async ({ parent, segment, parentName }) => {
        try {
          const dir = await files.observe(parent, segment, 'directory')
          const log = await sessionLogIn(files, dir, () => issue(new UnsupportedExternalLayout()))
          if (typeof mode !== 'string') {
            readRecords(await files.read(log), segment, log.endsWith('.zstd'), {
              purpose: 'proof',
              consume(event) {
                if (event.type !== 'session') addEventAttachmentRefs(mode, event)
              },
            })
            return
          }
          let header: SessionRecord | undefined
          const sessionId = await readSessionHeaderId(files, log, segment, mode, (record) => {
            header = record
          })
          if (mode === 'report')
            logs.push(
              new ExternalLog(
                sessionId,
                source.root,
                parentName,
                files,
                dir,
                log,
                header,
                source.layout === 'workspace',
              ),
            )
          else sessionIds.push(sessionId)
        } catch (error) {
          issue(error)
        }
      },
      files.signal ? { signal: files.signal } : undefined,
    )
    if (mode === 'report') {
      await files.verify()
      logs.sort(ExternalLog.compare)
      return { id, label, status, logs, sessionIds: logs.map((log) => log.sessionId) }
    }
    return { id, label, status, logs, sessionIds }
  } catch (error) {
    files.signal?.throwIfAborted()
    // 不向调用方泄露系统异常里的目录、文件名、日志内容。
    return {
      id,
      label,
      status: error instanceof UnsupportedExternalLayout ? 'unsupported' : 'unreadable',
      sessionIds: [],
      logs: [],
    }
  }
}

export async function readExternalSessions(home: string, signal?: AbortSignal): Promise<ExternalSource[]> {
  const result: ExternalSource[] = []
  for (const source of SOURCES) {
    signal?.throwIfAborted()
    const row = await readSource(home, source, new ExternalFiles(signal), 'report')
    signal?.throwIfAborted()
    if (row !== undefined) result.push(row)
  }
  return result
}

export interface ExternalCopies {
  readonly ids: ReadonlySet<string>
  readonly complete: boolean
  readonly current: () => Promise<boolean>
}

/** 判定孤儿与写前复查必须用同一份外部快照，不能在量完目录后重新取基准。 */
export function verifiedCopies(ids: ReadonlySet<string>, verify: () => Promise<string[]>): ExternalCopies {
  let checking: Promise<boolean> | undefined
  return {
    ids,
    complete: true,
    current: async () => {
      // 同批并发写组只合并在飞复核，之后的写组须重新读取。
      checking ??= verify()
        .then(
          () => true,
          () => false,
        )
        .finally(() => {
          checking = undefined
        })
      return checking
    },
  }
}

/** 不能把读不全当成没有副本。允许清除明确点名的本地条目，连带操作则须证明外部身份完整。 */
export async function externalCopyIds(home: string, signal?: AbortSignal): Promise<ExternalCopies> {
  try {
    const verify = await externalPresenceSnapshot(home, signal)
    return verifiedCopies(new Set((await verify()).map(bareSessionId)), verify)
  } catch {
    signal?.throwIfAborted()
    return { ids: new Set(), complete: false, current: () => Promise.resolve(false) }
  }
}

export interface ExternalPresenceMonitor {
  readonly verify: () => Promise<string[]>
  readonly verifyContainers: () => Promise<void>
}

/** 先读外部身份，宿主查询结束后复核。即使父会话在两处间移动，也不能把其孩子和缓存当孤儿。
 *  `verifyContainers` 供摘要逐份清理在全量核实通过后，只复核外层容器目录的结构变化。 */
export async function externalPresenceMonitor(home: string, signal?: AbortSignal): Promise<ExternalPresenceMonitor> {
  const unavailable = () =>
    verbErrorText('io', failureText('integration-unavailable'), '无法核实外部会话，请检查第三方来源')
  const files = new ExternalFiles(signal)
  const ids: string[] = []
  for (const source of SOURCES) {
    signal?.throwIfAborted()
    const row = await readSource(home, source, files, 'presence')
    if (!row) continue
    if (row.status !== 'ok') throw unavailable()
    ids.push(...row.sessionIds)
  }
  return {
    verify: async () => {
      try {
        await files.verify()
        return ids
      } catch {
        throw unavailable()
      }
    },
    verifyContainers: async () => {
      try {
        await files.verifyContainers()
      } catch {
        throw unavailable()
      }
    },
  }
}

export async function externalPresenceSnapshot(home: string, signal?: AbortSignal): Promise<() => Promise<string[]>> {
  return (await externalPresenceMonitor(home, signal)).verify
}

/** 先扫外部，再扫宿主，最后复核外部（含起初缺席的根）。不稳定就放弃本轮附件独占证明。 */
export async function externalAttachmentSnapshot(home: string): Promise<() => Promise<AttachmentRefSets>> {
  const refs = emptyAttachmentRefSets()
  const files = new ExternalFiles()
  await addLedgerReferences(home, files, refs)
  for (const source of SOURCES) {
    const row = await readSource(home, source, files, refs)
    if (row && row.status !== 'ok') throw new Error(`${row.label} 的外部会话日志无法完整读取`)
  }
  return async () => {
    try {
      await files.verify()
      return refs
    } catch {
      throw new Error('扫描期间外部会话目录或日志发生变化，无法复核')
    }
  }
}
