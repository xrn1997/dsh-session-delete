/**
 * 面板「维护」档左栏收尾项「可调项」的工作区（参考 `dsh-novel` 设置页的平铺发丝线版式）：
 * 三只数字输入 + 底部保存条。只在左栏点进「可调项」挂载时读一次当前值，保存走 `/config` 写支
 * （`configEditor.edit`）会让 **Node 半**重启；`config.saved` 只说明这一轮已交出去。
 * 表单只做本地校验（`CONFIG_LIMITS` 与 Node 半归一同一格）；服务端 400 / io 原文原样上屏，不吞、不改写。
 */
import { useId } from 'react'
import type { ReactElement } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { CONFIG_LIMITS } from '../../../shared/wire.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import type { ConfigDeps } from '../../api/remote.js'
import { Button } from '../../ui/Button.js'
import { PaneHeader } from './maintenance-parts.js'
import { CONFIG_FIELDS, useConfigSettings, type ConfigSaveState } from './use-config-settings.js'

function statusTextOf(save: ConfigSaveState, valid: boolean, dirty: boolean, t: Translate): string {
  switch (save.kind) {
    case 'failed':
      return t('config.saveFailed', { message: save.message })
    case 'saved':
      return t('config.saved')
    case 'idle':
    case 'saving':
      return !valid || dirty ? '' : t('config.unchanged')
    default:
      return assertNever(save, 'ConfigSaveState')
  }
}

interface ConfigCardProps {
  readonly config: ConfigDeps['config']
  readonly saveConfig: ConfigDeps['saveConfig']
  readonly t: Translate
}

function ConfigCard({ config, saveConfig, t }: ConfigCardProps): ReactElement {
  const idPrefix = useId()
  const { state, parsed, dirty, retryLoad, editField, submit } = useConfigSettings({ config, saveConfig })

  switch (state.kind) {
    case 'loading':
      return (
        <div className="sd-maint-scroll">
          <div className="sd-maint-scroll-inner">
            <div className="sd-maint-body">
              <div className="sd-maint-note">{t('config.loading')}</div>
            </div>
          </div>
        </div>
      )
    case 'failed':
      return (
        <div className="sd-maint-scroll">
          <div className="sd-maint-scroll-inner">
            <div className="sd-maint-body">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div role="alert" className="sd-maint-note" style={{ color: 'var(--dsw-alias-state-error-primary)' }}>
                  {t('config.loadFailed', { message: state.message })}
                </div>
                <div>
                  <Button variant="outline" size="sm" onClick={retryLoad}>
                    {t('config.retry')}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )
    case 'ready': {
      const saving = state.save.kind === 'saving'
      const status = statusTextOf(state.save, parsed.ok, dirty, t)
      return (
        <form
          aria-busy={saving}
          onSubmit={(event) => {
            event.preventDefault()
            submit()
          }}
          className="sd-maint-form"
          style={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minWidth: 0 }}
        >
          <div className="sd-maint-scroll">
            <div className="sd-maint-scroll-inner">
              <div className="sd-maint-body">
                {CONFIG_FIELDS.map(({ key, label, unit }) => {
                  const { min, max } = CONFIG_LIMITS[key]
                  const id = `${idPrefix}-${key}`
                  const bad = !parsed.ok && parsed.bad === key
                  return (
                    <div key={key} data-dsh-session-delete={`config-${key}`} className="sd-settings-row">
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                        <label htmlFor={id} className="sd-maint-subtitle" style={{ cursor: 'pointer' }}>
                          {t(label)}
                        </label>
                        {bad ? (
                          <div
                            role="alert"
                            className="sd-maint-note"
                            style={{ color: 'var(--dsw-alias-state-error-primary)' }}
                          >
                            {t('config.invalid', { min, max })}
                          </div>
                        ) : null}
                      </div>
                      <input
                        id={id}
                        className="sd-config-input"
                        type="number"
                        inputMode="numeric"
                        step={1}
                        min={min}
                        max={max}
                        disabled={saving}
                        value={state.draft[key]}
                        aria-invalid={bad || undefined}
                        onChange={(event) => {
                          editField(key, event.target.value)
                        }}
                      />
                      <span className="sd-settings-unit">{t(unit)}</span>
                    </div>
                  )
                })}
              </div>
            </div>
          </div>

          <div className="sd-maint-actionbar">
            <span role="status" className="sd-maint-note" style={{ flex: '1 1 auto', minWidth: 0 }}>
              {status}
            </span>
            <Button variant="primary" size="sm" type="submit" disabled={!parsed.ok || !dirty || saving}>
              {saving ? t('config.saving') : t('config.save')}
            </Button>
          </div>
        </form>
      )
    }
    default:
      return assertNever(state, 'ConfigState')
  }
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
      <PaneHeader title={t('config.title')} hint={t('config.hint')} />
      <ConfigCard config={config} saveConfig={saveConfig} t={t} />
    </section>
  )
}
