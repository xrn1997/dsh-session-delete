/**
 * 检索扫描的窄端口：主线程把「一条会话的解码 + 抽取」交给宿主进程内的 worker 池，
 * 或（层序上）由 `src/server/services/search/` 的实现自己完成。接口只到这里——动词层不认 `Worker`、不认协议。
 */
import type { SearchBodyHitWire, SearchPreviewWire, SearchSkippedWire } from '../../../shared/wire.js'

/** 检索任务与结论的身份基座：查询、行身份与组归属。 */
export interface SearchTaskIdentity {
  readonly rowId: string
  readonly groupId: string
  readonly query: string
}

/** 宿主事件流的一帧（归档档）：worker 拿到的是结构化克隆，不需要再读文件。 */
export interface SearchScanEvent {
  readonly type: string
  readonly time: number
  readonly data?: unknown
}

/** 扫描任务共有的分页窗字段。 */
export interface SearchScanWindow {
  readonly afterMessageIndex: number
  readonly limit: number
}

/** 回收站档正文扫描任务。 */
export interface ScanRawTask extends SearchTaskIdentity, SearchScanWindow {
  readonly mode: 'scan'
  readonly raw: Buffer
}

/** 归档档正文扫描任务。 */
export interface ScanEventsTask extends SearchTaskIdentity, SearchScanWindow {
  readonly mode: 'scan'
  readonly events: readonly SearchScanEvent[]
}

/** 回收站档命中预览任务。 */
export interface PreviewRawTask extends SearchTaskIdentity {
  readonly mode: 'preview'
  readonly raw: Buffer
  readonly previewIndex: number
}

/** 归档档命中预览任务。 */
export interface PreviewEventsTask extends SearchTaskIdentity {
  readonly mode: 'preview'
  readonly events: readonly SearchScanEvent[]
  readonly previewIndex: number
}

export type ScanBodyTask = ScanRawTask | ScanEventsTask
export type PreviewTask = PreviewRawTask | PreviewEventsTask
export type SearchScanTask = ScanBodyTask | PreviewTask

/** 一条会话的扫描/预览结论（判别联合：消除哑值与防御性缺省）。 */
export type SearchScanOutcome =
  | {
      readonly kind: 'hits'
      readonly lastHitIndex: number
      readonly hits: readonly SearchBodyHitWire[]
      /** 本会话达到 `limit` 后仍有剩余（由 `verbs/search` 判定是否原地续页）。 */
      readonly hasMore: boolean
    }
  | { readonly kind: 'skipped'; readonly reason: SearchSkippedWire['reason'] }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'preview'; readonly preview: SearchPreviewWire }
  | { readonly kind: 'preview-error'; readonly reason: 'bad-index' | 'too-large' | 'unreadable' }

/** 单任务毒害/序列化/超时/崩溃错：禁止回落到主线程同步重跑（防事件循环冻结或连带 OOM）。 */
export class WorkerTaskFailureError extends Error {
  readonly kind: 'timeout' | 'crash' | 'clone'
  constructor(kind: 'timeout' | 'crash' | 'clone', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'WorkerTaskFailureError'
    this.kind = kind
  }
}

export interface SearchScanPort {
  /** 扫一条会话。`signal` 中止时尽快停下并回 `cancelled`；实现负责复用线程，不重建池。 */
  scan(task: SearchScanTask, signal?: AbortSignal): Promise<SearchScanOutcome>
  /** 插件卸载 / 重载：终止 worker 并拒绝排队任务。 */
  dispose(): void
}
