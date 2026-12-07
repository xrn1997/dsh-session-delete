/**
 * 写链模块的入口：七个写入座位共用的一条 `apply → 解信封 → 回执摘要 → settlement → refresh` 生命周期
 * （ADR-0013 / ADR-0017 / ADR-0069），外加删除动作宿主与撤销横幅。
 *
 * 外部只 import 本文件；座位怎么排、busy 闸怎么开、进度怎么认领、撤销怎么起落是这一层的实现细节。
 * 边界由 `tests/dependency-direction.test.ts` 钉住。
 */
export { useBusyGate, type BusyGate, type GateRun } from './busy-gate.js'
export { DeleteActionHost } from './delete-action-host.js'
export { UndoToast } from './undo-toast.js'
export { useWriteProgress } from './use-write-progress.js'
export { WriteProgressLine } from './write-progress.js'
export {
  deleteSessionsFromBatch,
  deleteSessionFromMenu,
  moveSessionsFromMaintenance,
  unarchiveFromArchiveTab,
  purgeFromPanel,
  restoreFromPanel,
  type WriteOutcome,
} from './write-seats.js'
