/** 外部插件的清册能描述原始位置，却不能直接指定待搬目录。只提取关联键和展示标题。 */
import { z } from 'zod'
import { type IntegrationGroup, opaqueId, sessionId } from './model.js'

// https://github.com/TsubasaKotori/dsh-qingzhou/blob/3c0322493b64a20693af0e537f60e539e28140e9/lib/archiver.js#L177-L214
// workspace 是项目目录段，归档清册可重建。只有日志头和目录匹配时才使用标题。
const archive = z.object({
  version: z.literal(1),
  entries: z.array(
    z.object({
      sessionId,
      workspace: z.string().regex(/^[a-zA-Z0-9._~-]{1,255}$/u),
      title: z.string().nullish(),
    }),
  ),
})

export function qingzhouArchive(value: unknown): IntegrationGroup[] {
  const seen = new Set<string>()
  const groups: IntegrationGroup[] = []
  for (const { sessionId, workspace, title } of archive.parse(value).entries) {
    const id = opaqueId(workspace, sessionId)
    if (seen.has(id)) continue
    seen.add(id)
    groups.push({
      id,
      label: sessionId,
      members: [{ role: 'binding', sessionId }],
      archive: { projectDir: workspace, title: title?.replace(/\s+/gu, ' ').trim().slice(0, 120) ?? '' },
    })
  }
  return groups
}
