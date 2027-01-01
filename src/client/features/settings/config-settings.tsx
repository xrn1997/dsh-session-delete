/** 只挂载当前设置表单。宿主服务缺席时，支持清单和文件配置指引仍可用。 */
import { useId } from 'react'
import type { ReactElement } from 'react'
import { assertNever } from '../../../shared/assert-never.js'
import { CONFIG_LIMITS } from '../../../shared/wire.js'
import { zhTranslate, type Translate } from '../../lib/copy.js'
import type { ConfigForms } from '../../scene.js'
import { useClientScene } from '../../scene.js'
import { Button } from '../../ui/Button.js'
import { AgentSettings } from './agent-settings.js'
import { IntegrationControls } from './integration-settings.js'
import { PaneHeader } from './maintenance-parts.js'
import { CONFIG_FIELDS, useConfigSettings, type SettingsPage } from './use-config-settings.js'

interface ConfigCardProps {
  readonly page: SettingsPage
  readonly catalog?: ReactElement | undefined
  readonly forms: ConfigForms
  readonly onAgentSaved?: (() => void) | undefined
  readonly t: Translate
}

function ConfigCard({ forms, t, page, catalog, onAgentSaved }: ConfigCardProps): ReactElement {
  const idPrefix = useId()
  const state = useConfigSettings(forms, page, t, onAgentSaved)
  switch (state.kind) {
    case 'loading':
      return (
        <div className="sd-maint-scroll">
          <div className="sd-maint-body">
            <div className="sd-maint-note">{t('config.loading')}</div>
            {catalog}
          </div>
        </div>
      )
    case 'failed':
      return (
        <div className="sd-maint-scroll">
          <div className="sd-maint-body">
            <div role="alert" className="sd-maint-note sd-config-error">
              {t('config.loadFailed', { message: state.message })}
            </div>
            {state.retry && (
              <div>
                <Button variant="outline" size="sm" onClick={state.retry}>
                  {t('config.retry')}
                </Button>
              </div>
            )}
            {catalog}
          </div>
        </div>
      )
    case 'ready': {
      const { disabled, saving, dirty, overwrite } = state
      return (
        <form
          aria-busy={saving}
          onSubmit={(event) => {
            event.preventDefault()
            state.submit()
          }}
          className="sd-maint-form"
        >
          <div className="sd-maint-scroll">
            <div className="sd-maint-body">
              {page === 'config' && state.showTakeover && (
                <div className="sd-settings-row">
                  <div className="sd-config-label">
                    <label htmlFor={idPrefix + '-takeover'} className="sd-maint-subtitle">
                      {t('config.takeOverDelete')}
                    </label>
                    <div className="sd-maint-note" id={idPrefix + '-takeover-hint'}>
                      {t('config.takeOverHint')}
                    </div>
                    {Object.hasOwn(state.user, 'takeOverDelete') && (
                      <div className="sd-config-override">
                        {t('config.overridden')}
                        <Button
                          size="sm"
                          disabled={disabled}
                          aria-label={t('config.inheritField', { field: t('config.takeOverDelete') })}
                          onClick={() => state.editTakeover(undefined, true)}
                        >
                          {t('config.inherit')}
                        </Button>
                      </div>
                    )}
                  </div>
                  <input
                    className="sd-agent-switch"
                    id={idPrefix + '-takeover'}
                    aria-describedby={idPrefix + '-takeover-hint'}
                    type="checkbox"
                    role="switch"
                    checked={state.takeOverDelete}
                    aria-checked={state.takeOverDelete}
                    disabled={disabled}
                    onChange={(event) => state.editTakeover(event.target.checked)}
                  />
                </div>
              )}
              {page === 'integrations' ? (
                <IntegrationControls state={state} t={t} />
              ) : page === 'agent' ? (
                <AgentSettings
                  revision={state.revision}
                  stale={state.stalePermissions}
                  value={state.agent}
                  onChange={state.editAgent}
                  saving={disabled}
                  t={t}
                  user={state.agentUser}
                  inherited={state.inherited}
                />
              ) : (
                CONFIG_FIELDS.map(({ key, label, unit }) => {
                  const { min, max } = CONFIG_LIMITS[key]
                  const id = `${idPrefix}-${key}`
                  const bad = state.invalid.has(key)
                  const inherited = state.base[key]
                  return (
                    <div key={key} data-dsh-session-delete={`config-${key}`} className="sd-settings-row">
                      <div className="sd-config-label">
                        <label htmlFor={id} className="sd-maint-subtitle">
                          {t(label)}
                        </label>
                        {Object.hasOwn(state.user, key) && (
                          <div className="sd-config-override">
                            {t('config.overridden')}
                            {typeof inherited === 'number' && (
                              <Button
                                size="sm"
                                disabled={disabled}
                                aria-label={t('config.inheritField', { field: t(label) })}
                                onClick={() => state.editNumber(key, String(inherited), true)}
                              >
                                {t('config.inherit')}
                              </Button>
                            )}
                          </div>
                        )}
                        {bad ? (
                          <div id={`${id}-error`} role="alert" className="sd-maint-note sd-config-error">
                            {t('config.invalid', { min, max })}
                          </div>
                        ) : null}
                      </div>
                      <div className="sd-settings-value sd-config-input">
                        <input
                          id={id}
                          aria-describedby={bad ? `${id}-unit ${id}-error` : `${id}-unit`}
                          type="text"
                          inputMode="numeric"
                          disabled={disabled}
                          value={state.text[key]}
                          aria-invalid={bad || undefined}
                          onChange={(event) => {
                            state.editNumber(key, event.target.value)
                          }}
                        />
                        <span className="sd-settings-unit" id={`${id}-unit`}>
                          {t(unit)}
                        </span>
                      </div>
                    </div>
                  )
                })
              )}
              {catalog}
            </div>
          </div>

          <div className="sd-maint-actionbar">
            {page === 'agent' && (
              <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={state.disableAll}>
                {t('agent.reset')}
              </Button>
            )}
            <span role={state.alert ? 'alert' : 'status'} className="sd-maint-note sd-maint-actionbar-summary">
              {state.note}
            </span>
            <Button variant="outline" size="sm" type="button" disabled={!dirty || saving} onClick={state.discard}>
              {t('config.discard')}
            </Button>
            {overwrite ? (
              <Button
                variant="primary"
                size="sm"
                type="button"
                disabled={!state.canSave}
                onClick={() => state.submit(true)}
              >
                {t('config.overwrite')}
              </Button>
            ) : (
              <Button variant="primary" size="sm" type="submit" disabled={!state.canSave}>
                {saving ? t('config.saving') : t('config.save')}
              </Button>
            )}
          </div>
        </form>
      )
    }
    default:
      return assertNever(state, 'ConfigState')
  }
}

export interface ConfigSettingsProps {
  readonly page?: SettingsPage
  readonly catalog?: ReactElement
  readonly onAgentSaved?: () => void
  readonly t?: Translate
}

export function ConfigPane({
  page = 'config',
  catalog,
  onAgentSaved,
  t = zhTranslate,
}: ConfigSettingsProps): ReactElement {
  const forms = useClientScene().settings.use()
  return (
    <section data-dsh-session-delete="config-card" className="sd-maint-pane">
      <PaneHeader
        title={t(`${page}.title`)}
        hint={t(page === 'integrations' ? 'integrations.settings.hint' : `${page}.hint`)}
      />
      {forms ? (
        <ConfigCard page={page} catalog={catalog} forms={forms} onAgentSaved={onAgentSaved} t={t} />
      ) : (
        <div className="sd-maint-scroll">
          <div className="sd-maint-body">
            <p role="status" className="sd-maint-note">
              {t('config.unavailable')}
            </p>
            {catalog}
          </div>
        </div>
      )}
    </section>
  )
}
