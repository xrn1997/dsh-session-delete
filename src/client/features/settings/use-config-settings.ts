/** 宿主共享快照负责生效值。面板仅保留逐字段草稿和保存状态。 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  AGENT_OFF,
  AGENT_PERMISSIONS,
  CONFIG_LIMITS,
  CONFIG_VALUE,
  type AgentPermissions,
} from '../../../shared/wire.js'
import type { ConfigForms, SettingsChange } from '../../scene.js'
import { useClientScene } from '../../scene.js'
import { useLatest } from '../../state/value-store.js'
import type { CopyKey, Translate } from '../../lib/copy.js'
import { ENTRY_ID } from '../../lib/plugin.js'

export type ConfigFieldKey = keyof typeof CONFIG_LIMITS
type AgentKey = keyof AgentPermissions
type Field = ConfigFieldKey | AgentKey

export const CONFIG_FIELDS: readonly {
  readonly key: ConfigFieldKey
  readonly label: CopyKey
  readonly unit: CopyKey
}[] = [
  { key: 'orphanPreviewLimit', label: 'config.orphanPreviewLimit', unit: 'config.unit.items' },
  { key: 'maxAttachmentBytes', label: 'config.maxAttachmentBytes', unit: 'config.unit.bytes' },
  { key: 'maxJsonRefBytes', label: 'config.maxJsonRefBytes', unit: 'config.unit.bytes' },
]

const numbers = CONFIG_VALUE.omit({ agent: true })
const permissions = CONFIG_VALUE.pick({ agent: true })
const agentKeys = Object.keys(AGENT_OFF) as AgentKey[]
type Draft = Partial<Record<Field, { value: string | boolean; unset: boolean; revision: number }>>
type Save =
  | { kind: 'idle' | 'saving' }
  | { kind: 'failed'; message: string }
  | { kind: 'saved'; revision: number | undefined }

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function useConfigSettings(forms: ConfigForms, agentMode: boolean, t: Translate, onAgentSaved?: () => void) {
  const scene = useClientScene()
  const { form, mirror } = useMemo(() => ({ form: forms.get(ENTRY_ID), mirror: forms.describe() }), [forms])
  const snapshot = useSyncExternalStore(
    useCallback((notify) => form.subscribe(notify), [form]),
    () => form.getSnapshot(),
  )
  const error = useSyncExternalStore(
    useCallback((notify) => mirror.subscribe(notify), [mirror]),
    () => mirror.getSnapshot().error,
  )
  const [draft, setDraft] = useState<Draft>({})
  const [save, setSave] = useState<Save>({ kind: 'idle' })
  const saving = useRef(false)
  const dirty = Object.keys(draft).length > 0
  const leaving = useLatest({ dirty, t })
  const notifyDropped = useCallback(() => {
    const latest = leaving.current
    if (latest.dirty) scene.undo.notify(latest.t('config.dropped'))
  }, [scene, leaving])
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (!saving.current) notifyDropped()
    }
  }, [notifyDropped])

  const { status, value, revision, writable } = snapshot
  const retry = () => {
    void mirror.ensure()
  }
  if (status === 'loading' && !error) return { kind: 'loading' } as const

  // 只校验当前页拥有的字段，异常数值不妨碍撤权。
  const config = agentMode ? undefined : numbers.safeParse(value).data
  const access = agentMode ? permissions.safeParse(value).data : undefined
  if (status !== 'ready' || revision === undefined || (!config && !access)) {
    return {
      kind: 'failed',
      message: error ?? t('config.unavailable'),
      retry: status === 'loading' ? retry : null,
    } as const
  }

  const base = record(snapshot.base)
  const user = record(snapshot.user)
  const inherited = AGENT_PERMISSIONS.partial().safeParse(base.agent).data ?? {}
  const original = access?.agent ?? AGENT_OFF
  const agent = { ...original }
  const text: Partial<Record<ConfigFieldKey, string>> = {}
  const invalid = new Set<ConfigFieldKey>()
  const ops: SettingsChange[] = []
  const stalePermissions = new Set<AgentKey>()
  let conflict = false
  if (config) {
    for (const { key } of CONFIG_FIELDS) {
      const change = draft[key]
      text[key] = String(change?.unset ? base[key] : (change?.value ?? config[key]))
      if (!change) continue
      if (change.revision !== revision) conflict = true
      const raw = text[key].trim()
      const parsed = numbers.shape[key].safeParse(Number(raw))
      if (!/^\d+$/.test(raw) || !parsed.success) invalid.add(key)
      else ops.push(change.unset ? { op: 'unset', path: [key] } : { op: 'set', path: [key], value: parsed.data })
    }
  } else {
    for (const key of agentKeys) {
      const change = draft[key]
      if (!change) continue
      if (change.revision !== revision || (change.unset && change.value !== inherited[key])) {
        conflict = true
        stalePermissions.add(key)
      }
      Object.assign(agent, { [key]: change.value })
      const path = ['agent', key]
      ops.push(change.unset ? { op: 'unset', path } : { op: 'set', path, value: change.value })
    }
  }

  const discard = () => {
    if (saving.current) return
    setSave({ kind: 'idle' })
    setDraft({})
  }
  const edit = (key: Field, next: string | boolean, unset: boolean, unchanged: boolean) => {
    if (!writable || saving.current) return
    setSave({ kind: 'idle' })
    setDraft((prev) => {
      const result = { ...prev }
      if (!unset && unchanged) Reflect.deleteProperty(result, key)
      else result[key] = { value: next, unset, revision: agentMode ? revision : (prev[key]?.revision ?? revision) }
      return result
    })
  }
  const editNumber = (key: ConfigFieldKey, raw: string, unset = false) => {
    edit(key, raw, unset, raw === String(config?.[key]))
  }
  const editAgent = <K extends AgentKey>(key: K, next: AgentPermissions[K], unset = false) => {
    edit(key, next, unset, next === original[key])
  }
  const disableAll = () => {
    // 显式禁止每一项。即使当前已经关闭，也不能让上层今后的授权生效。
    if (!writable || saving.current) return
    setSave({ kind: 'idle' })
    setDraft(Object.fromEntries(agentKeys.map((key) => [key, { value: AGENT_OFF[key], unset: false, revision }])))
  }
  const disabled = save.kind === 'saving' || !writable
  const canSave = !disabled && dirty && !invalid.size && !(agentMode && conflict)
  const submit = (overwrite = false) => {
    if (saving.current || !canSave || (conflict && !overwrite)) return
    const latest = form.getSnapshot()
    if (latest.status !== 'ready' || !latest.writable || revision !== latest.revision) return
    saving.current = true
    setSave({ kind: 'saving' })
    void (async () => {
      let accepted = false
      try {
        // 由宿主按版本校验并写入。直接改 profile 会绕过覆盖规则，提前报成功会掩盖宿主拒绝（ADR-0125、ADR-0127）。
        accepted = await form.mutate(ops, revision)
        if (accepted) {
          setDraft({})
          setSave({ kind: 'saved', revision: form.getSnapshot().revision })
          if (agentMode) onAgentSaved?.()
        } else {
          setSave({ kind: 'failed', message: t('config.rejected') })
        }
      } catch (cause) {
        setSave({ kind: 'failed', message: cause instanceof Error ? cause.message : String(cause) })
      } finally {
        if (!mounted.current && !accepted) notifyDropped()
        saving.current = false
      }
    })()
  }
  const note = !writable
    ? t('config.readOnly')
    : conflict
      ? t(agentMode ? 'config.agentConflict' : 'config.conflict')
      : save.kind === 'failed'
        ? t('config.saveFailed', { message: save.message })
        : save.kind === 'saved' && save.revision === revision
          ? t('config.saved')
          : dirty
            ? ''
            : t('config.unchanged')

  return {
    kind: 'ready',
    revision,
    text,
    agent,
    inherited,
    user,
    stalePermissions,
    agentUser: record(user.agent),
    base,
    invalid,
    dirty,
    disabled,
    canSave,
    note,
    saving: save.kind === 'saving',
    alert: conflict || save.kind === 'failed',
    overwrite: conflict && !agentMode,
    editNumber,
    editAgent,
    disableAll,
    submit,
    discard,
  } as const
}
