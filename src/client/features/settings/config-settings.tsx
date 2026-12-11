/**
 * 面板「维护」档左栏收尾项「可调项」的工作区（参考 `dsh-novel` 设置页的平铺发丝线版式）：
 * 三只数字输入 + 底部保存条。只在左栏点进「可调项」挂载时读一次当前值，保存走 `/config` 写支
 * （`configEditor.edit`）会让 **Node 半**重启；`config.saved` 只说明这一轮已交出去。
 * 表单只做本地校验（`CONFIG_LIMITS` 与 Node 半归一同一格）；服务端 400 / io 原文原样上屏，不吞、不改写。
 */
import { useEffect, useId, useState } from 'react'
import type { ReactElement } from 'react'
import { CONFIG_LIMITS, type SessionDeleteConfigWire } from '../../../shared/wire.js'
import { zhTranslate, type CopyKey, type Translate } from '../../lib/copy.js'
import type { ConfigDeps } from '../../api/remote.js'
import { Button } from '../../ui/Button.js'

type FieldKey = keyof SessionDeleteConfigWire
/** 三个字段的顺序、文案与单位：键名与线上契约同字，顺序就是表单从上到下的顺序。 */
const FIELDS: readonly { readonly key: FieldKey; readonly label: CopyKey; readonly unit: CopyKey }[] = [
  { key: 'orphanPreviewLimit', label: 'config.orphanPreviewLimit', unit: 'config.unit.items' },
  { key: 'maxAttachmentBytes', label: 'config.maxAttachmentBytes', unit: 'config.unit.bytes' },
  { key: 'maxJsonRefBytes', label: 'config.maxJsonRefBytes', unit: 'config.unit.bytes' },
]

type Draft = Record<FieldKey, string>
type Parsed =
  | { readonly ok: true; readonly value: SessionDeleteConfigWire }
  | { readonly ok: false; readonly bad: FieldKey | null }

function draftOf(config: SessionDeleteConfigWire): Draft {
  return {
    orphanPreviewLimit: String(config.orphanPreviewLimit),
    maxAttachmentBytes: String(config.maxAttachmentBytes),
    maxJsonRefBytes: String(config.maxJsonRefBytes),
  }
}

/** 空串 / 小数 / 越界都是同一句「需为 min–max 的整数」；第一个不合格的字段决定报在哪一行。 */
function parseDraft(draft: Draft): Parsed {
  const value: SessionDeleteConfigWire = { orphanPreviewLimit: 0, maxAttachmentBytes: 0, maxJsonRefBytes: 0 }
  for (const { key } of FIELDS) {
    const raw = draft[key].trim()
    const parsed = raw === '' ? Number.NaN : Number(raw)
    const { min, max } = CONFIG_LIMITS[key]
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) return { ok: false, bad: key }
    value[key] = parsed
  }
  return { ok: true, value }
}

interface ConfigCardProps {
  readonly config: ConfigDeps['config']
  readonly saveConfig: ConfigDeps['saveConfig']
  readonly t: Translate
}

function ConfigCard({ config, saveConfig, t }: ConfigCardProps): ReactElement {
  const idPrefix = useId()
  const [phase, setPhase] = useState<'loading' | 'ready' | 'failed'>('loading')
  const [current, setCurrent] = useState<SessionDeleteConfigWire | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let alive = true
    setPhase('loading')
    setFailure(null)
    setSaved(false)
    void config().then((outcome) => {
      if (!alive) return
      if (!outcome.ok) {
        setPhase('failed')
        setFailure(outcome.failure.message)
        return
      }
      setCurrent(outcome.value)
      setDraft(draftOf(outcome.value))
      setPhase('ready')
    })
    return () => {
      alive = false
    }
  }, [config, reload])

  const parsed: Parsed = draft === null ? { ok: false, bad: null } : parseDraft(draft)
  const dirty = current !== null && parsed.ok && FIELDS.some(({ key }) => parsed.value[key] !== current[key])

  const submit = (): void => {
    // 表单回车绕得过禁用按钮：在飞重复提交是同一组值写两遍，未改动也会白重启这一行；两种都先挡住。
    if (saving || !parsed.ok || !dirty) return
    setSaving(true)
    setFailure(null)
    setSaved(false)
    void saveConfig(parsed.value)
      .then((outcome) => {
        if (!outcome.ok) {
          setFailure(outcome.failure.message)
          return
        }
        setCurrent(outcome.value)
        setDraft(draftOf(outcome.value))
        setSaved(true)
      })
      .finally(() => {
        setSaving(false)
      })
  }

  if (phase === 'loading') {
    return (
      <div className="sd-maint-body sd-stable-scroll">
        <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>{t('config.loading')}</div>
      </div>
    )
  }
  if (phase === 'failed') {
    return (
      <div className="sd-maint-body sd-stable-scroll">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div role="alert" style={{ fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-state-error-primary)' }}>
            {t('config.loadFailed', { message: failure ?? '' })}
          </div>
          <div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setReload((n) => n + 1)
              }}
            >
              {t('config.retry')}
            </Button>
          </div>
        </div>
      </div>
    )
  }

  const status =
    failure !== null
      ? t('config.saveFailed', { message: failure })
      : saved
        ? t('config.saved')
        : !parsed.ok || dirty
          ? ''
          : t('config.unchanged')

  return (
    <form
      aria-busy={saving}
      onSubmit={(event) => {
        event.preventDefault()
        submit()
      }}
      style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0, overflow: 'hidden' }}
    >
      <div className="sd-maint-body sd-stable-scroll">
        <div style={{ maxWidth: 760, width: '100%' }}>
          {FIELDS.map(({ key, label, unit }) => {
            const { min, max } = CONFIG_LIMITS[key]
            const id = `${idPrefix}-${key}`
            const bad = !parsed.ok && parsed.bad === key
            return (
              <div key={key} data-dsh-session-delete={`config-${key}`} className="sd-settings-row">
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                  <label
                    htmlFor={id}
                    style={{ fontSize: 13.5, lineHeight: '19px', fontWeight: 500, cursor: 'pointer' }}
                  >
                    {t(label)}
                  </label>
                  {bad ? (
                    <div
                      role="alert"
                      style={{ fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-state-error-primary)' }}
                    >
                      {t('config.invalid', { min, max })}
                    </div>
                  ) : null}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <input
                    id={id}
                    className="sd-config-input"
                    type="number"
                    inputMode="numeric"
                    step={1}
                    min={min}
                    max={max}
                    disabled={saving}
                    value={draft?.[key] ?? ''}
                    aria-invalid={bad || undefined}
                    onChange={(event) => {
                      const next = event.target.value
                      setDraft((old) => (old === null ? old : { ...old, [key]: next }))
                      setSaved(false)
                      setFailure(null)
                    }}
                  />
                  <span style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>{t(unit)}</span>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div className="sd-maint-actionbar">
        <span
          role="status"
          style={{ flex: '1 1 auto', minWidth: 0, fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}
        >
          {status}
        </span>
        <Button variant="primary" size="sm" type="submit" disabled={!parsed.ok || !dirty || saving}>
          {saving ? t('config.saving') : t('config.save')}
        </Button>
      </div>
    </form>
  )
}

export interface ConfigSettingsProps {
  /** 整套 remote 的切片；测试可以只给维护依赖（缺这两件时本项不渲染）。 */
  readonly deps: Partial<ConfigDeps>
  readonly t?: Translate
}

/** 维护左栏「可调项」工作区：点进时挂载并读一次 `/config`。 */
export function ConfigPane({ deps, t = zhTranslate }: ConfigSettingsProps): ReactElement | null {
  const config = deps.config
  const saveConfig = deps.saveConfig
  if (config === undefined || saveConfig === undefined) return null
  return (
    <section data-dsh-session-delete="config-card" className="sd-maint-pane">
      <div className="sd-maint-head">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: '1 1 auto', minWidth: 0 }}>
          <div style={{ fontSize: 15, fontWeight: 600, lineHeight: '21px' }}>{t('config.title')}</div>
          <div style={{ fontSize: 12, lineHeight: '17px', color: 'var(--sd-label-tertiary)' }}>{t('config.hint')}</div>
        </div>
      </div>
      <ConfigCard config={config} saveConfig={saveConfig} t={t} />
    </section>
  )
}
