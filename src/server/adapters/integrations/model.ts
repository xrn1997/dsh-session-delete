import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { IntegrationProvider } from '../../../shared/integration-catalog.js'
import { bareSessionId } from '../../services/domain/closure.js'

export interface IntegrationMember {
  sessionId: string
  role: 'current' | 'shared' | 'history' | 'binding' | 'annotation'
  order?: number
}
export interface IntegrationGroup {
  id: string
  label: string
  members: IntegrationMember[]
}
export interface IntegrationSource {
  id: string
  provider: IntegrationProvider
  label: string
  status: 'ok' | 'unreadable' | 'unsupported'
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
export const reference = z.object({ sessionId })
export const key = z.string().min(1).max(2048)

// 稳定区分同名实例和对话，不能把聊天键、账号、绝对路径传给客户端。
export function opaqueId(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24)
}
