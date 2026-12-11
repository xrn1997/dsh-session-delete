/**
 * 显示名次序（ADR-0058）：子会话 `label` 非空优先，否则日志标题。两半共用这一条——
 * 浏览器半的清单 / 详情与 Node 半的归档检索、筛选预览、批量预取都只投影它，不各写一份。
 */
export function preferredNameOf(row: { readonly label?: string | undefined; readonly title: string }): string {
  return row.label !== undefined && row.label !== '' ? row.label : row.title
}
