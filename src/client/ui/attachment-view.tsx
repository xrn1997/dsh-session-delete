/**
 * 一条附件：图片给缩略图 + 放大框，普通文件给下载 chip。地址只由 `attachmentId` + `kind` 寻址；
 * 图裂了就换占位（不把破图留在屏上），放大框复用 `Modal` 的 Escape / 焦点归位 / 蒙层。
 * 文件和图片共用**经过响应校验**的保存路径：200 + 失败信封不是可下载的文件，缺响应也不必让浏览器存个假文件。
 * 附件是消息的一部分：`align` 由调用面给，条本身不自认角色。
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { type TrashDetailAttachmentWire } from '../../shared/wire.js'
import { isRemoteResult } from '../../shared/wire-envelope.js'
import { PARAMS, ROUTES } from '../../shared/routes.js'
import { apiPath } from '../api/api-base.js'
import type { Translate } from '../lib/copy.js'
import { localizedFailure } from '../lib/failure.js'
import { Button } from './Button.js'
import { Modal } from './Modal.js'
import { fileSizeText } from '../lib/format.js'
import { IconWarningOutlineRegular } from './icons.js'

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

/** 空串与缺席同义：宿主侧的 `name` 是可选建议名，空串不是名字（兜底文案与"不带 name 查询"都看它）。 */
function nameOf(a: TrashDetailAttachmentWire): string | undefined {
  return a.name === undefined || a.name === '' ? undefined : a.name
}

const IMAGE_BUTTON: CSSProperties = {
  display: 'block',
  padding: 0,
  border: 0,
  background: 'none',
  cursor: 'zoom-in',
  maxWidth: '100%',
}

const THUMB: CSSProperties = {
  display: 'block',
  maxWidth: '100%',
  maxHeight: 260,
  // 缩略图框有上限：按 contain 收进去而不是被裁掉一角（缩略图用来认出这张图，不是裁切预览）。
  objectFit: 'contain',
  borderRadius: 'var(--sd-radius-lg)',
  background: 'var(--dsw-alias-bg-layer-2)',
}

const FILE_CHIP: CSSProperties = {
  display: 'inline-block',
  // 原生按钮的边框/底色会把它从"链接 chip"变成一块控件：这里清掉，只留文字外观。
  // `font: inherit` 也是同一条：UA 的按钮字体/行高与周围的链接 chip 不同，不清会看出字形跳变。
  border: 0,
  padding: 0,
  background: 'none',
  cursor: 'pointer',
  textAlign: 'inherit',
  font: 'inherit',
  maxWidth: '100%',
  // 文件名是宿主日志里的自由文本：长名字要能折行，别把消息条撑破。
  wordBreak: 'break-all',
  fontSize: 12,
  color: 'var(--dsw-alias-label-secondary)',
  textDecoration: 'underline',
}

const UNAVAILABLE: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 6,
  fontSize: 12,
  color: 'var(--sd-label-tertiary)',
}

/** 图裂之后的占位仍要说清是哪一件（名字 + 体量 + 「附件不可用」）：只剩一句「不可用」就把「哪张没了」也丢了。 */
function Unavailable({ attachment, t }: { attachment: TrashDetailAttachmentWire; t: Translate }) {
  const label =
    nameOf(attachment) ?? (attachment.kind === 'file' ? t('detail.attachment.file') : t('detail.attachment.alt'))
  return (
    <span style={UNAVAILABLE}>
      <IconWarningOutlineRegular size={13} />
      <span style={{ wordBreak: 'break-all' }}>{label}</span>
      <span>{fileSizeText(attachment.bytes)}</span>
      <span>{t('detail.attachment.unavailable')}</span>
    </span>
  )
}

/**
 * 保存附件：图片收 `image/*`，普通文件收服务端固定的 `application/octet-stream`；两者都先校验响应，
 * 200 + JSON 失败信封按服务端原文上屏，不落成".json 假文件"或零字节文件。
 */
async function downloadAttachment(
  attachment: TrashDetailAttachmentWire,
  t: Translate,
  signal: AbortSignal,
): Promise<void> {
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
  if (signal.aborted) return
  let name = nameOf(attachment) ?? `attachment-${attachment.attachmentId.slice(7, 15)}`
  if (attachment.kind === 'file') {
    // 服务端清洗后的中文名在 `filename*=UTF-8''…` 里；解开它，别退回日志里的建议名。
    const encoded = /^attachment; filename\*=UTF-8''(.+)$/iu.exec(
      response.headers.get('content-disposition') ?? '',
    )?.[1]
    if (encoded !== undefined) {
      try {
        name = decodeURIComponent(encoded)
      } catch {
        // 头部被代理改写 / 坏 % 序列：留着日志建议名，不让解码错误盖住保存本身。
      }
    }
  } else if (!/\.\w+$/u.test(name)) {
    // 图片响应是 inline、仓库里没有原始扩展名；按真实媒体类型补一个，别落成无扩展名的哈希文件。
    name += `.${type.slice(6).replace('jpeg', 'jpg')}`
  }
  const link = document.createElement('a')
  const objectUrl = URL.createObjectURL(blob)
  // 捕获函数引用再延迟释放：测试/宿主可能在本拍之后换掉全局 URL，闭包里别再查一次。
  // eslint-disable-next-line @typescript-eslint/unbound-method -- lib.dom 把 revokeObjectURL 声明成 URL 静态方法（隐式 this），它不读 this；下一行已用 .call(URL, …) 绑回正确接收者。
  const revoke = URL.revokeObjectURL
  try {
    link.href = objectUrl
    link.download = name
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    if (typeof revoke === 'function') setTimeout(() => revoke.call(URL, objectUrl), 0)
  }
}

/** 一条附件的保存状态与在飞请求：关闭预览/换预览时 abort，旧请求的失败与结果都不许污染新一帧。 */
function useAttachmentSave(t: Translate): {
  saving: boolean
  saveError: string | null
  save: (attachment: TrashDetailAttachmentWire) => Promise<void>
  resetSave: () => void
} {
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const active = useRef<AbortController | null>(null)
  // 卸载时取消在飞请求：组件都走了，没人再要这份字节或这条错误。
  useEffect(() => () => active.current?.abort(), [])
  const resetSave = (): void => {
    active.current?.abort()
    active.current = null
    setSaving(false)
    setSaveError(null)
  }
  const save = async (attachment: TrashDetailAttachmentWire): Promise<void> => {
    // 同一条附件同时只跑一次保存；按钮已禁用，这里兜住程序化重入。
    if (active.current !== null) return
    const request = new AbortController()
    active.current = request
    setSaving(true)
    setSaveError(null)
    try {
      await downloadAttachment(attachment, t, request.signal)
    } catch (error) {
      // abort 是"用户换目标/关框"的正常路径，不把它上屏成保存失败。
      if (!request.signal.aborted) {
        setSaveError(
          t('detail.attachment.saveFailed', {
            message: error instanceof Error ? error.message : String(error),
          }),
        )
      }
    } finally {
      // abort 后清理由 `resetSave` 做；这里只收正常完成/失败那一拍，避免旧请求把新一帧的 saving 关掉。
      if (!request.signal.aborted) {
        active.current = null
        setSaving(false)
      }
    }
  }
  return { saving, saveError, save, resetSave }
}

/** 普通文件 chip：点击走与图片相同的校验下载，失败在同一行上屏（原生 `<a download>` 没有失败面）。 */
function FileDownload({ attachment, t }: { attachment: TrashDetailAttachmentWire; t: Translate }) {
  const { saving, saveError, save } = useAttachmentSave(t)
  return (
    <span style={{ maxWidth: '100%' }}>
      <button type="button" style={FILE_CHIP} disabled={saving} onClick={() => void save(attachment)}>
        {nameOf(attachment) ?? t('detail.attachment.file')} · {fileSizeText(attachment.bytes)}
        {saving ? ` · ${t('detail.attachment.saving')}` : ''}
      </button>
      {saveError !== null && (
        <span
          role="alert"
          style={{
            display: 'block',
            color: 'var(--dsw-alias-state-error-primary)',
            // 服务端原文可能带 `sha256:<64 hex>` 这种无空格长记号：不折行会撑出气泡宽度、被详情块的
            // overflow 裁掉首个字符（真机 2026-12-03：`Save failed` 显示成 `ave failed`），所以这里要能断词。
            wordBreak: 'break-word',
          }}
        >
          {saveError}
        </span>
      )}
    </span>
  )
}

/**
 * 一条消息的全部附件，顺序照日志（用户先发图后发文件）。`align` 是这一行的对齐：用户行靠右、助手行靠左。
 * `failed` 按 `attachmentId` 记：同一内容哈希可能被引用多次，裂一次就不再画破图。
 */
export function AttachmentStrip({
  attachments,
  t,
  align = 'end',
}: {
  attachments: readonly TrashDetailAttachmentWire[]
  t: Translate
  align?: 'start' | 'end'
}) {
  const [preview, setPreview] = useState<TrashDetailAttachmentWire | null>(null)
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const { saving, saveError, save, resetSave } = useAttachmentSave(t)
  if (attachments.length === 0) return null
  const markFailed = (id: string) => setFailed((prev) => new Set(prev).add(id))
  const openPreview = (attachment: TrashDetailAttachmentWire): void => {
    setPreview(attachment)
    // 旧的保存请求（可能还挂在上一张图的放大框上）到此为止；新预览不继承它的结果。
    resetSave()
  }
  const closePreview = (): void => {
    setPreview(null)
    resetSave()
  }
  return (
    <>
      <div
        data-sd-attachment-strip
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: 8,
          justifyContent: align === 'start' ? 'flex-start' : 'flex-end',
          minWidth: 0,
        }}
      >
        {attachments.map((a, index) => {
          const key = `${a.attachmentId}:${String(index)}`
          const name = nameOf(a)
          if (a.kind === 'file') return <FileDownload key={key} attachment={a} t={t} />
          if (failed.has(a.attachmentId)) {
            return (
              <span key={key}>
                <Unavailable attachment={a} t={t} />
              </span>
            )
          }
          const alt = name ?? t('detail.attachment.alt')
          return (
            <button
              key={key}
              type="button"
              style={IMAGE_BUTTON}
              aria-label={t('detail.attachment.open', { name: alt })}
              onClick={() => openPreview(a)}
            >
              {/* 缩略图懒加载：一段会话可能带几十张图，屏外的先不取；放大框那张不带 lazy（点开就要图）。 */}
              <img
                src={attachmentUrl(a)}
                alt={alt}
                loading="lazy"
                style={THUMB}
                onError={() => markFailed(a.attachmentId)}
              />
            </button>
          )
        })}
      </div>
      <Modal
        open={preview !== null}
        onClose={closePreview}
        title={preview === null ? t('detail.attachment.preview') : (nameOf(preview) ?? t('detail.attachment.preview'))}
        closeLabel={t('common.close')}
        footer={
          preview === null ? undefined : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%' }}>
              <span
                style={{
                  flex: '1 1 auto',
                  minWidth: 0,
                  fontSize: 12,
                  lineHeight: '17px',
                  color: 'var(--dsw-alias-state-error-primary)',
                  wordBreak: 'break-word',
                }}
              >
                {saveError ?? ''}
              </span>
              <Button variant="outline" size="sm" disabled={saving} onClick={() => void save(preview)}>
                {saving ? t('detail.attachment.saving') : t('detail.attachment.save')}
              </Button>
            </div>
          )
        }
      >
        {preview === null ? null : failed.has(preview.attachmentId) ? (
          <Unavailable attachment={preview} t={t} />
        ) : (
          <img
            src={attachmentUrl(preview)}
            alt={nameOf(preview) ?? t('detail.attachment.alt')}
            /* 尺寸已知时把比例写进盒：图没到之前先占住位置，标题不会在加载完成时上下跳（CLS）。
               同时给 `height: auto`——否则 height 属性会把缩放后的高度钉死。 */
            width={preview.width}
            height={preview.height}
            decoding="async"
            style={{
              display: 'block',
              maxWidth: '100%',
              maxHeight: '80vh',
              margin: '0 auto',
              ...(preview.height === undefined ? {} : { height: 'auto' }),
            }}
            onError={() => markFailed(preview.attachmentId)}
          />
        )}
      </Modal>
    </>
  )
}
