/** 批量请求的编码与分批。移入的范围约束由预览决定，不能在这里拆分。 */
import { JSON_BODY_MAX_BYTES, PARAMS, ROUTES, type ApplyAction, type FilterMoveGuard } from '../../shared/routes.js'
import { WIRE_VALUE_GUARDS, type ApplyOutcome } from '../../shared/wire.js'
import { requestOutcome, type RemoteOutcome } from './transport.js'

type TrashGuard =
  | { readonly selectionCode: string }
  | { readonly purgeRevisions: readonly string[]; readonly selectionCode?: string }
  | { readonly undoRevisions: readonly string[] }
export type ApplyGuard = FilterMoveGuard | TrashGuard

function applyBody(action: ApplyAction, ids: readonly string[], guard?: ApplyGuard) {
  return {
    [PARAMS.action]: action,
    [PARAMS.ids]: ids,
    ...(guard && 'extraIds' in guard ? { [PARAMS.filterGuard]: guard } : guard),
  }
}

/** 需要整批核对的动作在确认前按实际编码检查字节数。 */
export function applyFitsRequest(action: ApplyAction, ids: readonly string[], guard?: ApplyGuard): boolean {
  return jsonBytes(applyBody(action, ids, guard)) <= JSON_BODY_MAX_BYTES
}

const encoder = new TextEncoder()
const jsonBytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength

function applyPages(action: ApplyAction, ids: readonly string[], guard?: ApplyGuard) {
  const whole = applyBody(action, ids, guard)
  if (
    !guard ||
    'selectionCode' in guard ||
    !('purgeRevisions' in guard || 'undoRevisions' in guard) ||
    jsonBytes(whole) <= JSON_BODY_MAX_BYTES
  )
    return [whole]
  const revisions = 'undoRevisions' in guard ? guard.undoRevisions : guard.purgeRevisions
  // 非法输入交给服务端整单拒绝，避免分批后反而通过长度或重复 id 检查。
  if (ids.length !== revisions.length || new Set(ids).size !== ids.length) return [whole]
  const page = (from: number, to: number) =>
    applyBody(
      action,
      ids.slice(from, to),
      'undoRevisions' in guard
        ? { undoRevisions: revisions.slice(from, to) }
        : { ...guard, purgeRevisions: revisions.slice(from, to) },
    )
  const overhead = jsonBytes(page(0, 0))
  const pages = []
  let from = 0
  let size = overhead
  for (const [index, id] of ids.entries()) {
    const pair = jsonBytes(id) + jsonBytes(revisions[index])
    if (overhead + pair > JSON_BODY_MAX_BYTES) return [whole]
    // 除首对外，两个数组各增加一个逗号。
    if (size + pair + (index === from ? 0 : 2) > JSON_BODY_MAX_BYTES) {
      pages.push(page(from, index))
      from = index
      size = overhead
    }
    size += pair + (index === from ? 0 : 2)
  }
  pages.push(page(from, ids.length))
  return pages
}

export async function requestApply(
  action: ApplyAction,
  ids: readonly string[],
  guard: ApplyGuard | undefined,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RemoteOutcome<ApplyOutcome[]>> {
  const pages = applyPages(action, ids, guard)
  const value: ApplyOutcome[] = []
  let sent = 0
  for (const body of pages) {
    const result = await requestOutcome(ROUTES.apply, body, WIRE_VALUE_GUARDS.apply, timeoutMs, signal)
    if (pages.length === 1) return result
    if (!result.ok) {
      if (!sent) return result
      // 连接失败后不再发送后续批次，保留前几批的真实回执。
      for (const id of ids.slice(sent)) value.push({ id, action, ok: false, error: result.failure })
      break
    }
    for (const row of result.value) value.push(row)
    sent += body.ids.length
  }
  return { ok: true, value }
}
