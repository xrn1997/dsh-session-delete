import { useId, useState, type ReactElement } from 'react'
import { AGENT_ACCESS, AGENT_PERMISSIONS, PURGE_ACCESS, type AgentPermissions } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'

const labels = {
  list: 'agent.list',
  preview: 'agent.preview',
  trash: 'menu.delete',
  restore: 'trash.row.restore',
  purge: 'trash.row.purge',
} as const
const groups = [
  { title: 'agent.read', actions: ['list', 'preview'] },
  { title: 'agent.manage', actions: ['trash', 'restore'] },
  { title: 'agent.danger', actions: ['purge'] },
] as const

interface Props {
  readonly value: AgentPermissions
  readonly saving: boolean
  readonly onChange: <K extends keyof AgentPermissions>(key: K, next: AgentPermissions[K], unset?: boolean) => void
  readonly stale: ReadonlySet<keyof AgentPermissions>
  readonly revision: number
  readonly inherited: { [K in keyof AgentPermissions]?: AgentPermissions[K] | undefined }
  readonly user: Record<string, unknown>
  readonly t: Translate
}

export function AgentSettings({ value, saving, onChange, t, user, inherited, revision, stale }: Props): ReactElement {
  const prefix = useId()
  const [pending, setConfirm] = useState<{
    key: 'enabled' | 'trash' | 'restore'
    unset: boolean
    revision: number
  } | null>(null)
  const confirm = pending?.revision === revision && !saving ? pending : null
  const choose = <K extends keyof AgentPermissions>(key: K, next: AgentPermissions[K], unset = false) => {
    if (key === 'enabled' && next === true) return setConfirm({ key: 'enabled', unset, revision })
    if ((key === 'trash' || key === 'restore') && next === 'allow') {
      setConfirm({ key, unset, revision })
      return
    }
    onChange(key, next, unset)
  }
  const label = (key: keyof AgentPermissions) => {
    const name = t(key === 'enabled' ? 'agent.enable' : labels[key])
    const base = inherited[key]
    return (
      <div className="sd-config-label">
        <label htmlFor={prefix + key}>{name}</label>
        {stale.has(key) && (
          <span className="sd-maint-note sd-config-error" id={prefix + key + '-stale'}>
            {t('config.reselect')}
          </span>
        )}
        {Object.hasOwn(user, key) && (
          <div className="sd-config-override">
            {t('config.overridden')}
            {base !== undefined && (
              <Button
                size="sm"
                aria-label={t('config.inheritField', { field: name })}
                disabled={saving}
                onClick={() => choose(key, base, true)}
              >
                {t('config.inherit')}
              </Button>
            )}
          </div>
        )}
      </div>
    )
  }
  return (
    <div className="sd-agent">
      <div className="sd-settings-row sd-maint-subtitle">
        {label('enabled')}
        <input
          id={prefix + 'enabled'}
          aria-describedby={stale.has('enabled') ? prefix + 'enabled-stale' : undefined}
          className="sd-agent-switch"
          aria-checked={value.enabled}
          type="checkbox"
          role="switch"
          checked={value.enabled}
          disabled={saving}
          onChange={() => choose('enabled', !value.enabled)}
        />
      </div>
      {groups.map((group) => (
        <fieldset key={group.title} disabled={!value.enabled || saving}>
          <legend>{t(group.title)}</legend>
          {group.actions.map((action) => (
            <div key={action} className="sd-settings-row">
              {label(action)}
              <select
                id={prefix + action}
                aria-describedby={stale.has(action) ? prefix + action + '-stale' : undefined}
                className="sd-config-input"
                value={value[action]}
                onChange={(event) => choose(action, AGENT_PERMISSIONS.shape[action].parse(event.target.value))}
              >
                {(action === 'purge' ? PURGE_ACCESS : AGENT_ACCESS).map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`agent.${mode}`)}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </fieldset>
      ))}
      {confirm !== null && (
        <ConfirmDialog
          title={confirm.key === 'enabled' ? t('agent.enable') : t(labels[confirm.key])}
          closeLabel={t('common.close')}
          cancelLabel={t('common.cancel')}
          confirmLabel={t(confirm.key === 'enabled' ? 'agent.continue' : 'agent.allow')}
          busy={false}
          danger={confirm.key !== 'enabled'}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            if (confirm.key === 'enabled') onChange('enabled', true, confirm.unset)
            else onChange(confirm.key, 'allow', confirm.unset)
            setConfirm(null)
          }}
        >
          <p>{t(confirm.key === 'enabled' ? 'agent.warning' : 'agent.unattended')}</p>
          {confirm.key === 'enabled' && (value.trash === 'allow' || value.restore === 'allow') && (
            <p>{t('agent.unattended')}</p>
          )}
        </ConfirmDialog>
      )}
    </div>
  )
}
