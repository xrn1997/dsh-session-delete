/**
 * 回收站面板顶部的临时调研横幅：纯静态外链，仅点击关闭按钮后写入 localStorage 永久隐藏。
 * 点击问卷链接不关闭横幅，也不在点击事件中同步卸载链接节点；下个版本下线时随维护页调研栏目与 `SURVEY_URL` 一并移除。
 */
import { useEffect, useState, type ReactElement } from 'react'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import { PLUGIN_KEY_PREFIX, SURVEY_URL } from '../../lib/plugin.js'
import { useClientScene, type ClientScene } from '../../scene.js'
import { IconCloseOutlineRegular, IconFeedbackOutlineRegular } from '../../ui/icons.js'

export { SURVEY_URL }
export const SURVEY_DISMISS_KEY = `${PLUGIN_KEY_PREFIX}.survey.29259806.dismissed`

/** 宿主 webview 的 origin 为不透明 `null` 或存储受限时 `localStorage` 可能抛错：按当前场景兜住切走再切回的重挂。 */
const memoryDismissedScenes = new WeakSet<ClientScene>()

function readDismissed(scene: ClientScene): boolean {
  // 配额用尽时写入失败，读取仍然可以成功。
  if (memoryDismissedScenes.has(scene)) return true
  if (typeof window === 'undefined') return false
  try {
    return window.localStorage.getItem(SURVEY_DISMISS_KEY) === '1'
  } catch {
    return false
  }
}

function writeDismissed(scene: ClientScene): void {
  if (typeof window === 'undefined') {
    memoryDismissedScenes.add(scene)
    return
  }
  try {
    window.localStorage.setItem(SURVEY_DISMISS_KEY, '1')
  } catch {
    // 隐私模式或受限存储下退回当次场景内存隐藏，不阻断交互。
    memoryDismissedScenes.add(scene)
  }
}

export interface SurveyBannerProps {
  readonly t?: Translate
}

export function SurveyBanner({ t = zhTranslate }: SurveyBannerProps): ReactElement | null {
  const scene = useClientScene()
  const [dismissed, setDismissed] = useState(() => readDismissed(scene))

  useEffect(() => {
    if (typeof window === 'undefined') return
    const sync = (event: StorageEvent): void => {
      if (event.key !== null && event.key !== SURVEY_DISMISS_KEY) return
      let storage: Storage
      try {
        storage = window.localStorage
      } catch {
        return
      }
      if (event.storageArea !== null && event.storageArea !== storage) return
      if (event.newValue !== '1') memoryDismissedScenes.delete(scene)
      setDismissed(readDismissed(scene))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [scene])

  if (dismissed) return null

  const dismiss = (): void => {
    writeDismissed(scene)
    setDismissed(true)
  }

  return (
    <div
      className="sd-survey-banner"
      data-dsh-session-delete="survey-banner"
      role="region"
      aria-label={t('panel.survey.label')}
    >
      <span className="sd-survey-icon" aria-hidden="true">
        <IconFeedbackOutlineRegular size={15} />
      </span>
      <span className="sd-survey-text">{t('panel.survey.message')}</span>
      <span className="sd-survey-actions">
        <a className="sd-survey-link" href={SURVEY_URL} target="_blank" rel="noopener noreferrer">
          {t('panel.survey.action')}
        </a>
        <button
          type="button"
          className="sd-icon-btn sd-survey-dismiss"
          aria-label={t('panel.survey.dismiss')}
          title={t('panel.survey.dismiss')}
          onClick={dismiss}
        >
          <IconCloseOutlineRegular size={14} />
        </button>
      </span>
    </div>
  )
}
