/**
 * 失败文案的**唯一本地化入口**：Node 半与通道诊断只交「码 + 参数」（`shared/failure-text.ts`），
 * 句子住本插件字典的 `failure.*` 键。所有会把 `RemoteFailure` 变成上屏字符串的地方都走这里，
 * 于是「英文界面里夹一句中文错误」在结构上就发不出来。
 *
 * **翻译器在激活时装一次**（`index.tsx`）：失败文案是诊断性的短命文字，没有组件上下文可挂；
 * 语言在会话中切换时，已经落成的错误句不重译（与宿主"注册期文案只读一次"的已知限制同源）。
 * 未安装时回退内置 zh（与 `copy.ts` 的缺省一致，测试也因此不必额外接线）。
 */
import {
  FAILURE_TEXT_DETAILS_KEY,
  isFailureText,
  type FailureText,
  type FailureTextCode,
  type FailureTextParams,
} from '../../shared/failure-text.js'
import type { RemoteFailure } from '../../shared/wire.js'
import { zhTranslate, type CopyKey, type Translate } from './copy.js'

let translator: Translate = zhTranslate

/** 激活时调用一次：此后所有失败文案按这个 `t` 出话。交回清理函数，卸载时只还原自己装的那一任。 */
export function installFailureTranslator(t: Translate): () => void {
  const previous = translator
  translator = t
  return () => {
    if (translator === t) translator = previous
  }
}

/** 码 → 字典键的**唯一映射**。`Record<FailureTextCode, CopyKey>` 是闸：加了码不补文案就编译不过。 */
const KEY_OF: Record<FailureTextCode, CopyKey> = {
  'entry-missing': 'failure.entry-missing',
  'trash-dir-missing': 'failure.trash-dir-missing',
  'session-missing': 'failure.session-missing',
  'session-dir-missing': 'failure.session-dir-missing',
  'project-missing': 'failure.project-missing',
  'session-running': 'failure.session-running',
  'log-unreadable': 'failure.log-unreadable',
  'log-too-large': 'failure.log-too-large',
  'archive-unreadable': 'failure.archive-unreadable',
  'service-missing': 'failure.service-missing',
  'store-missing': 'failure.store-missing',
  'corpus-unavailable': 'failure.corpus-unavailable',
  'cleanup-logs': 'failure.cleanup-logs',
  'cleanup-objects': 'failure.cleanup-objects',
  'cleanup-proof': 'failure.cleanup-proof',
  'cleanup-recheck': 'failure.cleanup-recheck',
  'orphan-refs': 'failure.orphan-refs',
  'orphan-objects': 'failure.orphan-objects',
  'orphan-cache': 'failure.orphan-cache',
  'attachment-unreadable': 'failure.attachment-unreadable',
  'attachment-too-large': 'failure.attachment-too-large',
  'ledger-failed': 'failure.ledger-failed',
  'move-refused': 'failure.move-refused',
  'rollback-incomplete': 'failure.rollback-incomplete',
  'workspace-changed': 'failure.workspace-changed',
  'filter-changed': 'failure.filter-changed',
  'integration-protected': 'failure.integration-protected',
  'integration-whole': 'failure.integration-whole',
  'integration-move': 'failure.integration-move',
  'integration-unavailable': 'failure.integration-unavailable',
  'integration-stale': 'failure.integration-stale',
  'integration-unreadable': 'failure.integration-unreadable',
  'selection-changed': 'failure.selection-changed',
  'purge-changed': 'failure.purge-changed',
  'undo-changed': 'failure.undo-changed',
  'orphan-scan-unavailable': 'failure.orphan-scan-unavailable',
  'projection-unavailable': 'failure.projection-unavailable',
  'preview-unavailable': 'failure.preview-unavailable',
  'preview-too-large': 'failure.preview-too-large',
  'receipt-missing': 'failure.receipt-missing',
  'receipt-null': 'failure.receipt-null',
  'bad-request': 'failure.bad-request',
  'bad-method': 'failure.bad-method',
  'route-missing': 'failure.route-missing',
  'operation-failed': 'failure.operation-failed',
  'channel-timeout': 'failure.channel-timeout',
  'channel-aborted': 'failure.channel-aborted',
  'channel-unreachable': 'failure.channel-unreachable',
  'channel-shape': 'failure.channel-shape',
  'channel-not-envelope': 'failure.channel-not-envelope',
  unauthenticated: 'failure.unauthenticated',
  'untrusted-origin': 'failure.untrusted-origin',
}

/**
 * 一条失败的**上屏原文**：带 `details.text` 就按码出话，否则回退协议原文（老服务端 / 未知码 / 脏值）。
 * 回退是设计内的：老一代收不到码，宁可显示原文，也不能显示键名或空句。
 */
export function localizedFailure(failure: RemoteFailure): string {
  const spec = failure.details?.[FAILURE_TEXT_DETAILS_KEY]
  if (!isFailureText(spec)) return failure.message
  return renderFailureText(spec, translator)
}

export function renderFailureText(spec: FailureText, t: Translate): string {
  return t(KEY_OF[spec.code], localizeParams(spec.params, t))
}

/** 数组参数按当前语言的列表分隔符拼起来：标点归语言，不归协议。 */
function localizeParams(
  params: FailureTextParams | undefined,
  t: Translate,
): Record<string, string | number> | undefined {
  if (params === undefined) return undefined
  const out: Record<string, string | number> = {}
  for (const [name, value] of Object.entries(params)) {
    out[name] = typeof value === 'string' || typeof value === 'number' ? value : value.join(t('list.separator'))
  }
  return out
}

/** 同一条失败，但把 `message` 换成上屏原文（其余字段原样带走：`code` / `details` 还归诊断用）。 */
export function localizeFailure(failure: RemoteFailure): RemoteFailure {
  return { ...failure, message: localizedFailure(failure) }
}
