import { type TrashDetailAttachmentWire } from '../../shared/wire.js'
import { isRemoteResult } from '../../shared/wire-envelope.js'
import { PARAMS, ROUTES } from '../../shared/routes.js'
import { apiPath } from './api-base.js'
import type { Translate } from '../lib/copy.js'
import { localizedFailure } from '../lib/failure.js'

/** 取数地址只从校验过的 id 与 kind 派生：不接受路径与任意查询串，故不存在「读任意文件」的入口。 */
export function attachmentUrl(a: TrashDetailAttachmentWire): string {
  const query = new URLSearchParams({
    [PARAMS.attachmentId]: a.attachmentId,
    [PARAMS.attachmentKind]: a.kind,
    [PARAMS.attachmentBytes]: String(a.bytes),
  })
  if (a.kind === 'image') {
    if (a.mediaType !== undefined) query.set(PARAMS.attachmentMediaType, a.mediaType)
    if (a.width !== undefined) query.set(PARAMS.attachmentWidth, String(a.width))
    if (a.height !== undefined) query.set(PARAMS.attachmentHeight, String(a.height))
  }
  if (a.kind === 'file' && a.name !== undefined && a.name !== '') {
    query.set(PARAMS.attachmentName, a.name)
  }
  return apiPath(`${ROUTES.attachment.path}?${query.toString()}`)
}

/**
 * 保存附件：图片收 `image/*`，普通文件收服务端固定的 `application/octet-stream`；两者都先校验响应，
 * 200 + JSON 失败信封按服务端原文上屏，不落成".json 假文件"或零字节文件。
 */
export async function fetchAttachment(
  attachment: TrashDetailAttachmentWire,
  t: Translate,
  signal: AbortSignal,
): Promise<{ blob: Blob; type: string; disposition: string }> {
  const response = await fetch(attachmentUrl(attachment), { signal })
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  const binary = attachment.kind === 'file' ? type === 'application/octet-stream' : type.startsWith('image/')
  if (!response.ok || !binary) {
    let message = response.ok ? t('detail.attachment.unavailable') : `HTTP ${String(response.status)}`
    if (type === 'application/json') {
      try {
        const body: unknown = await response.json()
        // 判形住 `shared/wire-envelope.ts`（I5：信封只在一处认）：这条路径不走 remote.ts，
        // 所以本地化得在这里再做一次，别让保存失败停在中文原文上。
        if (isRemoteResult(body) && !body.ok && body.error.message !== '') message = localizedFailure(body.error)
      } catch {
        // 保留状态码 / 不可用文案。
      }
    }
    throw new Error(message)
  }
  const blob = await response.blob()
  return { blob, type, disposition: response.headers.get('content-disposition') ?? '' }
}
