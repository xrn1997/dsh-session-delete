import { useId, useState, type ReactElement } from 'react'
import { AGENT_ACCESS, AGENT_PERMISSIONS, AGENT_TOOL_NAMES, type AgentPermissions } from '../../../shared/wire.js'
import type { Translate } from '../../lib/copy.js'
import { Button } from '../../ui/Button.js'
import { ConfirmDialog } from '../../ui/confirm-dialog.js'
import {
  IconListOutlineRegular,
  IconRestoreOutlineRegular,
  IconSearchOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
} from '../../ui/icons.js'

const labels = {
  list: 'agent.list',
  preview: 'agent.preview',
  trash: 'menu.delete',
  restore: 'trash.row.restore',
  purge: 'trash.row.purge',
} as const
/** 配置契约仍保留四档原值；界面把推荐档排在禁止之后。 */
const PURGE_ORDER = ['deny', 'confirm', 'manual', 'ask'] as const
const tools = [
  ['list', IconListOutlineRegular],
  ['preview', IconSearchOutlineRegular],
  ['trash', IconTrashOutlineRegular],
  ['restore', IconRestoreOutlineRegular],
  ['purge', IconWarningOutlineRegular],
] as const

function modeLabel(
  action: string,
  mode: string,
): 'agent.deny' | 'agent.ask' | 'agent.allow' | 'agent.manual' | 'agent.purge.ask' | 'agent.purge.confirm' {
  if (action === 'purge') {
    if (mode === 'ask') return 'agent.purge.ask'
    if (mode === 'confirm') return 'agent.purge.confirm'
    if (mode === 'manual') return 'agent.manual'
  }
  if (mode === 'ask') return 'agent.ask'
  if (mode === 'allow') return 'agent.allow'
  return 'agent.deny'
}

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
  const purgeHint = value.purge === 'deny' ? null : t(`agent.purge.${value.purge}Hint`)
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
  const source = (key: keyof AgentPermissions) => {
    const base = inherited[key]
    if (!Object.hasOwn(user, key)) {
      return key !== 'enabled' && base !== undefined ? (
        <span className="sd-config-override">{t('agent.inherited')}</span>
      ) : null
    }
    return (
      <div className="sd-config-override">
        {t('config.overridden')}
        {base !== undefined && (
          <Button
            size="sm"
            aria-label={t('config.inheritField', { field: t(key === 'enabled' ? 'agent.enable' : labels[key]) })}
            disabled={saving}
            onClick={() => choose(key, base, true)}
          >
            {t('config.inherit')}
          </Button>
        )}
      </div>
    )
  }
  const conflict = (key: keyof AgentPermissions) =>
    stale.has(key) && (
      <span className="sd-maint-note sd-config-error" id={prefix + key + '-stale'}>
        {t('config.reselect')}
      </span>
    )
  return (
    <div className="sd-agent">
      <div className="sd-agent-header sd-maint-subtitle">
        <div>
          <label htmlFor={prefix + 'enabled'}>{t('agent.enable')}</label>
          {source('enabled')}
        </div>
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
        {conflict('enabled')}
      </div>
      <fieldset disabled={!value.enabled || saving}>
        <legend>{t('agent.nav')}</legend>
        <ul className="sd-agent-tools">
          {tools.map(([action, Icon]) => (
            <li key={action} className="sd-agent-row">
              <div className="sd-agent-name">
                <label htmlFor={prefix + action}>
                  <Icon size={16} />
                  {t(labels[action])}
                </label>
                <code id={prefix + action + '-tool'} className="sd-agent-tool">
                  {AGENT_TOOL_NAMES[action]}
                </code>
                {action === 'purge' && (
                  <span id={prefix + '-danger'} className="sd-agent-danger">
                    {t('agent.danger')}
                  </span>
                )}
              </div>
              {source(action)}
              <select
                id={prefix + action}
                aria-describedby={[
                  prefix + action + '-tool',
                  action === 'purge' && prefix + '-danger',
                  action === 'purge' && purgeHint && prefix + '-purge-hint',
                  stale.has(action) && prefix + action + '-stale',
                ]
                  .filter(Boolean)
                  .join(' ')}
                className="sd-config-input"
                value={value[action]}
                onChange={(event) => choose(action, AGENT_PERMISSIONS.shape[action].parse(event.target.value))}
              >
                {(action === 'purge' ? PURGE_ORDER : AGENT_ACCESS).map((mode) => (
                  <option key={mode} value={mode}>
                    {t(modeLabel(action, mode))}
                  </option>
                ))}
              </select>
              {conflict(action)}
            </li>
          ))}
        </ul>
        {purgeHint && (
          <div id={prefix + '-purge-hint'} className="sd-agent-purge-hint" aria-live="polite">
            {purgeHint}
          </div>
        )}
      </fieldset>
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
