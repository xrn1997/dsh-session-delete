/**
 * 检索扫描的窄端口：主线程把「一条会话的解码 + 抽取」交给宿主进程内的 worker 池，
 * 或（层序上）由 `src/server/services/search/` 的实现自己完成。接口只到这里——动词层不认 `Worker`、不认协议。
 */
import type { SearchBodyHitWire, SearchPreviewWire, SearchSkippedWire } from '../../../shared/wire.js'

/** 两类任务共有的几格：查询、行身份与续页起点都已归一。 */
export interface SearchScanTaskBase {
  readonly rowId: string
  readonly groupId: string
  readonly query: string
  readonly afterMessageIndex: number
  readonly limit: number
}

/** 宿主事件流的一帧（归档档）：worker 拿到的是结构化克隆，不需要再读文件。 */
export interface SearchScanEvent {
  readonly type: string
  readonly time: number
  readonly data?: unknown
}

/** 回收站档：日志字节 + 可选的预览下标。 */
export interface ScanRawTask extends SearchScanTaskBase {
  readonly raw: Buffer
  /** 给了就是预览任务：解码 + 抽取后只回一条 `SearchPreviewWire`，不构造正文命中。 */
  readonly previewIndex?: number
}

/** 归档档：宿主事件流；与日志任务共用同一套抽取与命中构造。 */
export interface ScanEventsTask extends SearchScanTaskBase {
  readonly events: readonly SearchScanEvent[]
  /** 给了就是归档预览：只回一条 `SearchPreviewWire`，不构造正文命中。 */
  readonly previewIndex?: number
}

export type SearchScanTask = ScanRawTask | ScanEventsTask

/** 一条会话的扫描结论：与 `verbs/search.ts` 的 `ScanOutcome` 同形，外加 `cancelled`（请求已取消）。 */
export interface SearchScanOutcome {
  readonly ok: boolean
  readonly lastHitIndex: number
  readonly hits: readonly SearchBodyHitWire[]
  readonly reason?: SearchSkippedWire['reason']
  readonly cancelled?: boolean
  /** 预览任务的成功值；扫描任务不填。 */
  readonly preview?: SearchPreviewWire
  /** 预览任务的失败面：坏下标归用户输入，超限 / 读不出归这一条会话。 */
  readonly previewError?: 'bad-index' | 'too-large' | 'unreadable'
}

export interface SearchScanPort {
  /** 扫一条会话。`signal` 中止时尽快停下并回 `cancelled`；实现负责复用线程，不重建池。 */
  scan(task: SearchScanTask, signal?: AbortSignal): Promise<SearchScanOutcome>
  /** 插件卸载 / 重载：终止 worker 并拒绝排队任务。 */
  dispose(): void
}
