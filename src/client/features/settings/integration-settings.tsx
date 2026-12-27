/** 「设置」始终列出全部支持范围，顶栏是否显示由独立的偏好决定。 */
import { useId, useState } from 'react'
import {
  IM_CHANNELS,
  INTEGRATION_CATALOG,
  INTEGRATION_DISPLAY,
  INTEGRATION_PROVIDERS,
} from '../../../shared/integration-catalog.js'
import { probeCapabilities } from '../../api/remote.js'
import type { Translate } from '../../lib/copy.js'
import { useClientScene } from '../../scene.js'
import { Button } from '../../ui/Button.js'
import type { useConfigSettings } from './use-config-settings.js'
import type { MaintenanceDeps } from './use-maintenance.js'

type Settings = Extract<ReturnType<typeof useConfigSettings>, { kind: 'ready' }>

export function IntegrationControls({ state, t }: { state: Settings; t: Translate }) {
  const name = useId()
  const base = state.displayBase
  return (
    <div className="sd-settings-row">
      <div className="sd-config-label">
        <span className="sd-maint-subtitle" id={name}>
          {t('integrations.settings.display')}
        </span>
        {Object.hasOwn(state.user, 'integrationDisplay') && (
          <div className="sd-config-override">
            {t('config.overridden')}
            {base !== undefined && (
              <Button
                type="button"
                size="sm"
                disabled={state.disabled}
                aria-label={t('config.inheritField', { field: t('integrations.settings.display') })}
                onClick={() => state.editDisplay(base, true)}
              >
                {t('config.inherit')}
              </Button>
            )}
          </div>
        )}
      </div>
      <div className="sd-integration-radio" role="radiogroup" aria-labelledby={name}>
        {INTEGRATION_DISPLAY.map((mode) => (
          <label key={mode}>
            <input
              type="radio"
              name={name}
              value={mode}
              disabled={state.disabled}
              checked={state.integrationDisplay === mode}
              onChange={() => state.editDisplay(mode)}
            />
            <span>{t(`integrations.settings.${mode}`)}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

export function IntegrationCatalog({ deps, t }: { deps: Pick<MaintenanceDeps, 'capabilities'>; t: Translate }) {
  const scene = useClientScene()
  const sources = scene.capabilities.useIntegrationSources()
  const [phase, setPhase] = useState<'idle' | 'checking' | 'failed'>('idle')
  const heading = useId()
  async function detect() {
    const ticket = scene.capabilities.issueProbe()
    setPhase('checking')
    const result = await probeCapabilities(deps)
    if (!ticket.current) {
      setPhase('idle')
      return
    }
    if (!result) {
      setPhase('failed')
      return
    }
    scene.capabilities.applyProbe(result)
    setPhase('idle')
  }
  return (
    <section className="sd-integration-catalog" aria-labelledby={heading}>
      <div className="sd-integration-catalog-head">
        <h3 id={heading} className="sd-maint-subtitle">
          {t('integrations.settings.support')}
        </h3>
        <Button type="button" size="sm" variant="outline" disabled={phase === 'checking'} onClick={() => void detect()}>
          {phase === 'checking' ? t('maintenance.scanning') : t('integrations.settings.detect')}
        </Button>
      </div>
      <p className="sd-maint-note">{t('integrations.settings.scope')}</p>
      {phase === 'failed' && (
        <p role="alert" className="sd-maint-note sd-config-error">
          {t('integrations.settings.error')}
        </p>
      )}
      <ul aria-busy={phase === 'checking'}>
        {INTEGRATION_PROVIDERS.map((provider) => {
          const { label, owner, feature } = INTEGRATION_CATALOG[provider]
          const found = sources?.includes(provider)
          return (
            <li key={provider}>
              <div className="sd-integration-project">
                <strong>{label}</strong>
                <span className="sd-maint-note">{owner}</span>
              </div>
              <p className="sd-maint-note">
                {feature === 'channels'
                  ? t('integrations.support.channels', { channels: Object.values(IM_CHANNELS).join(' · ') })
                  : t(`integrations.support.${feature}`)}
              </p>
              <span className="sd-maint-note" data-detected={found}>
                {t(
                  found === undefined
                    ? 'integrations.settings.unknown'
                    : found
                      ? 'integrations.settings.found'
                      : 'integrations.settings.absent',
                )}
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
