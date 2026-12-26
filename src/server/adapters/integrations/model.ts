import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { IntegrationProvider } from '../../../shared/integration-catalog.js'
import { bareSessionId } from '../../services/domain/closure.js'

export interface IntegrationMember {
  sessionId: string
  role: 'current' | 'shared' | 'history' | 'binding' | 'annotation' | 'receipt'
  modes?: ('live' | 'debug')[]
  order?: number
}
export interface IntegrationGroup {
  id: string
  label: string
  members: IntegrationMember[]
  /** 仅明确属于一段对话的关系有迁移语义。 */
  conversation?: boolean
  /** DS-Bot 明确登记的历史段，保持索引原始拼写。当前会话即使是已完成任务也不算历史段。 */
  segmentIds?: string[]
  /** 轻舟清册只为同项目下的实际归档补充标题，不重复认领会话。 */
  archive?: { projectDir: string; title: string }
  /** 私密和在途记录可用于保护，禁止投影到清单或详情。 */
  hidden?: boolean
  /** 明确的私密归档还需从其他来源的交叉引用中隐去。 */
  private?: boolean
}
export interface IntegrationSource {
  id: string
  provider: IntegrationProvider
  label: string
  status: 'ok' | 'unreadable' | 'unsupported'
  /** 私密归档无法核实时，其他索引或外部目录也不能提供交叉预览。 */
  privacyUnknown?: boolean
  /** 仅补充出处的文件损坏，不影响其他来源确认归属。 */
  annotationOnly?: boolean
  groups: IntegrationGroup[]
  /** 只在服务端复核这个来源的文件身份。 */
  current?: () => Promise<boolean>
}

// 第三方声明的 ID 只作关联键，绝不拼路径。拒绝路径、控制字符与空别名。
export const sessionId = z
  .string()
  .max(256)
  .regex(/^[\p{L}\p{N}_.~-]+$/u)
  .refine((id) => {
    const bare = bareSessionId(id)
    return bare !== '' && bare !== '.' && bare !== '..'
  })
export const optionalSessionId = sessionId.or(z.literal('')).nullish()
export const reference = z.object({ sessionId })
export const key = z.string().min(1).max(2048)

/** 按 `bareSessionId` 首见去重，保留原始拼写与首次出现顺序。 */
export function dedupeSessionIds(ids: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of ids) {
    const bare = bareSessionId(id)
    if (seen.has(bare)) continue
    seen.add(bare)
    out.push(id)
  }
  return out
}

/** 固定容量缓存：按文件身份 stamp 命中，超容整体清空避免无界增长。 */
export function createBoundedCache<V>(limit: number) {
  const map = new Map<string, V>()
  return {
    get: (path: string): V | undefined => map.get(path),
    set(path: string, value: V): void {
      if (map.size >= limit && !map.has(path)) map.clear()
      map.set(path, value)
    },
  }
}

// 稳定区分同名实例和对话，不能把聊天键、账号、绝对路径传给客户端。
export function opaqueId(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
}
