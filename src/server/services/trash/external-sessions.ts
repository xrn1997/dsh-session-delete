/**
 * 三处外部会话都是从宿主整目录搬走的原日志。只认固定深度与日志头，不读第三方清册、
 * 投影、导出件或冷归档附件。列表只取头；附件证明须读整本且在宿主扫描后复核。
 */
import { join } from 'node:path'
import { INTEGRATION_CATALOG, type IntegrationProvider } from '../../../shared/integration-catalog.js'
import { failureText, verbErrorText } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import type { SessionRecord } from '../log/session-log.js'
import {
  addAttachmentRefSets,
  emptyAttachmentRefSets,
  scanAttachmentIdsInEvents,
  type AttachmentRefSets,
} from './attachment-refs.js'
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
  {
    id: 'dsh-session-manager',
    root: 'dsh-delete-session-trash',
    layout: 'flat',
  },
  { id: 'dsh-bot-recovery', root: 'dsh-bot-session-recovery', layout: 'fingerprint' },
  { id: 'dsh-qingzhou', root: 'sessions-archive', layout: 'workspace' },
] as const
type Source = (typeof SOURCES)[number]

/** 能力探测只查三个根的存在性。权限错误留给手动检查诊断。 */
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
    if (layout === 'flat') {
      yield { parent: root, segment: name, parentName: undefined }
      continue
    }
    try {
      if (layout === 'fingerprint' && !/^[a-f0-9]{64}$/u.test(name)) throw new UnsupportedExternalLayout()
      const parent = await files.observe(root, name, 'directory')
      for await (const segment of subdirectories(files, parent, issue)) yield { parent, segment, parentName: name }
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
    status = error instanceof UnsupportedExternalLayout ? 'unsupported' : 'unreadable'
  }
  const logs: ExternalLog[] = []
  const sessionIds: string[] = []
  try {
    const root = await files.root(home, source.root)
    if (root === undefined) return undefined
    for await (const { parent, segment, parentName } of sessionDirs(files, root, source.layout, issue)) {
      try {
        const dir = await files.observe(parent, segment, 'directory')
        const log = await sessionLogIn(files, dir, () => issue(new UnsupportedExternalLayout()))
        if (typeof mode !== 'string') {
          readRecords(await files.read(log), segment, log.endsWith('.zstd'), {
            purpose: 'proof',
            consume(event: SessionRecord) {
              if (event.type !== 'session') addAttachmentRefSets(mode, scanAttachmentIdsInEvents([event]))
            },
          })
          continue
        }
        const sessionId = await readSessionHeaderId(files, log, segment, mode)
        if (mode === 'report') logs.push(new ExternalLog(sessionId, source.root, parentName, files.stamp(log)))
        else sessionIds.push(sessionId)
      } catch (error) {
        issue(error)
      }
    }
    if (mode === 'report') {
      await files.verify()
      logs.sort(ExternalLog.compare)
      return { id, label, status, logs, sessionIds: logs.map((log) => log.sessionId) }
    }
    return { id, label, status, logs, sessionIds }
  } catch (error) {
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

/** 点名删除回收站条目时，只用已核实的外部副本收窄连带清理范围。孤儿判定另需完整快照。 */
export async function externalCopyIds(home: string, signal?: AbortSignal): Promise<ReadonlySet<string>> {
  const sources = await readExternalSessions(home, signal)
  return new Set(sources.flatMap((source) => source.sessionIds.map(bareSessionId)))
}

/** 先读外部身份，宿主查询结束后复核。即使父会话在两处间移动，也不能把其孩子和缓存当孤儿。 */
export async function externalPresenceSnapshot(home: string): Promise<() => Promise<string[]>> {
  const unavailable = () =>
    verbErrorText('io', failureText('integration-unavailable'), '无法核实外部会话，请检查第三方来源')
  const files = new ExternalFiles()
  const ids: string[] = []
  for (const source of SOURCES) {
    const row = await readSource(home, source, files, 'presence')
    if (!row) continue
    if (row.status !== 'ok') throw unavailable()
    ids.push(...row.sessionIds)
  }
  return async () => {
    try {
      await files.verify()
      return ids
    } catch {
      throw unavailable()
    }
  }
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
