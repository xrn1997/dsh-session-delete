import { dirname } from 'node:path'
import { TRASH_DIR_NAME } from '../../../shared/wire.js'
import { SafeSnapshot, statOrAbsent, UnsupportedExternalLayout } from '../../adapters/ports/safe-snapshot.js'
import { hostFileStamp } from '../trash/external-log.js'
import { integrationChanged } from '../trash/integration-changed.js'
import type { MigrationTarget } from '../trash/integrations.js'
import type { CoreDeps } from '../../deps.js'
import { failureText, verbErrorText } from '../../errors.js'
import { bareSessionId } from '../domain/closure.js'
import { createBindingProtectionCache } from '../trash/binding-protection.js'

export async function checkBindings(
  deps: CoreDeps,
  ids: readonly string[],
  operation?: 'ordinary-move',
): Promise<string> {
  if (!ids.length) return ''
  const protection = await (deps.readBindingProtection
    ? deps.readBindingProtection(deps.home, ids)
    : (deps.bindingCache ?? createBindingProtectionCache()).read(deps, ids))
  for (const id of ids)
    if (protection.ids.has(bareSessionId(id))) {
      throw verbErrorText('live', failureText('integration-protected', { id }), `第三方插件仍在使用该会话：${id}`)
    }
  // 已命中的绑定优先给出具体原因。其余目标在仍可能运行的插件索引损坏时也不能当作无关联。
  if (protection.incomplete)
    throw verbErrorText('io', failureText('integration-unavailable'), '无法核实第三方插件的会话绑定，请检查来源')
  if (operation === 'ordinary-move' && ids.some((id) => protection.whole.has(bareSessionId(id))))
    throw verbErrorText('live', failureText('integration-whole'), '这条会话属于多段对话，请到「其他」确认整段迁移')
  return protection.stamp
}

// rename 会改变目录时间和父目录内容。回滚时认原目录及两端父目录的设备与文件编号，另拒绝链接和同名占位。
async function directoryId(path: string) {
  const stat = await statOrAbsent(path)
  if (!stat || !stat.isDirectory()) throw new UnsupportedExternalLayout()
  return [stat.dev, stat.ino].join('/')
}

async function migrationReturnCheck(source: string, destination: string) {
  const parent = dirname(source)
  const trash = dirname(destination)
  const [original, container, bin] = await Promise.all([directoryId(source), directoryId(parent), directoryId(trash)])
  return async () => {
    if (
      (await directoryId(trash)) !== bin ||
      (await directoryId(destination)) !== original ||
      (await directoryId(parent)) !== container ||
      (await statOrAbsent(source))
    )
      throw new UnsupportedExternalLayout()
  }
}

/** 摘工作区与目录移动之间还有异步调用，提交 rename 前同时复查两端。 */
export async function recheckDirectory(deps: CoreDeps, target: MigrationTarget, from: string, to: string) {
  const { sessionId, projectDir, copy, fileStamp } = target
  try {
    const checkReturn = await migrationReturnCheck(from, to)
    if (!(await new SafeSnapshot().root(deps.home, TRASH_DIR_NAME)) || (await statOrAbsent(to))) throw new Error()
    if (
      copy
        ? (await copy.migrationDirectory(deps.home, false)) !== from
        : (await hostFileStamp(deps.home, projectDir, sessionId)) !== fileStamp
    )
      throw new Error()
    return checkReturn
  } catch {
    throw integrationChanged()
  }
}

export async function recheckTarget(
  deps: CoreDeps,
  target: MigrationTarget,
  workspaceId: string | undefined,
  archived: boolean,
) {
  const { sessionId, projectDir, fileStamp } = target
  if (target.copy) {
    if (
      workspaceId !== target.workspaceId ||
      archived !== target.archived ||
      (await deps.host.projectDirOf(sessionId)) !== undefined ||
      (await deps.host.workspaceOf(sessionId)) !== workspaceId
    )
      throw integrationChanged()
    return
  }
  if (
    target.workspaceId !== workspaceId ||
    target.archived !== archived ||
    (await deps.host.projectDirOf(sessionId)) !== projectDir ||
    (await deps.host.workspaceOf(sessionId)) !== workspaceId ||
    (await hostFileStamp(deps.home, projectDir, sessionId).catch(() => undefined)) !== fileStamp
  )
    throw integrationChanged()
}
