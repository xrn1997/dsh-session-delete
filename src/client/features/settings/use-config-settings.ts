/**
 * 「可调项」面板的状态机（从 `config-settings.tsx` 抽出）：
 * 判别联合模型把「加载中 / 加载失败 / 就绪(空/保存中/已保存/保存失败)」所有非法组合从类型层面消灭，
 * 并用同步 `savingRef` 与 `aliveRef` 守卫连击与卸载后落地。
 */
import { useEffect, useReducer, useRef } from 'react'
import { CONFIG_LIMITS, type SessionDeleteConfigWire } from '../../../shared/wire.js'
import type { ConfigDeps } from '../../api/remote.js'
import type { CopyKey } from '../../lib/copy.js'

export type ConfigFieldKey = keyof SessionDeleteConfigWire

/** 三个字段的顺序、文案与单位：键名与线上契约同字，顺序就是表单从上到下的顺序。 */
export const CONFIG_FIELDS: readonly {
  readonly key: ConfigFieldKey
  readonly label: CopyKey
  readonly unit: CopyKey
}[] = [
  { key: 'orphanPreviewLimit', label: 'config.orphanPreviewLimit', unit: 'config.unit.items' },
  { key: 'maxAttachmentBytes', label: 'config.maxAttachmentBytes', unit: 'config.unit.bytes' },
  { key: 'maxJsonRefBytes', label: 'config.maxJsonRefBytes', unit: 'config.unit.bytes' },
]

export type ConfigDraft = Record<ConfigFieldKey, string>

export type ConfigParsed =
  | { readonly ok: true; readonly value: SessionDeleteConfigWire }
  | { readonly ok: false; readonly bad: ConfigFieldKey | null }

export type ConfigSaveState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'saving' }
  | { readonly kind: 'saved' }
  | { readonly kind: 'failed'; readonly message: string }

export type ConfigState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'failed'; readonly message: string }
  | {
      readonly kind: 'ready'
      readonly current: SessionDeleteConfigWire
      readonly draft: ConfigDraft
      readonly save: ConfigSaveState
    }

type ConfigAction =
  | { readonly type: 'load-start' }
  | { readonly type: 'load-failed'; readonly message: string }
  | { readonly type: 'load-ok'; readonly value: SessionDeleteConfigWire }
  | { readonly type: 'edit'; readonly key: ConfigFieldKey; readonly value: string }
  | { readonly type: 'save-start' }
  | { readonly type: 'save-ok'; readonly value: SessionDeleteConfigWire }
  | { readonly type: 'save-failed'; readonly message: string }

function draftOf(config: SessionDeleteConfigWire): ConfigDraft {
  return {
    orphanPreviewLimit: String(config.orphanPreviewLimit),
    maxAttachmentBytes: String(config.maxAttachmentBytes),
    maxJsonRefBytes: String(config.maxJsonRefBytes),
  }
}

/** 空串 / 小数 / 越界都是同一句「需为 min–max 的整数」；第一个不合格的字段决定报在哪一行。 */
export function parseConfigDraft(draft: ConfigDraft): ConfigParsed {
  const value: SessionDeleteConfigWire = { orphanPreviewLimit: 0, maxAttachmentBytes: 0, maxJsonRefBytes: 0 }
  for (const { key } of CONFIG_FIELDS) {
    const raw = draft[key].trim()
    const parsed = raw === '' ? Number.NaN : Number(raw)
    const { min, max } = CONFIG_LIMITS[key]
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) return { ok: false, bad: key }
    value[key] = parsed
  }
  return { ok: true, value }
}

function reduceConfigState(state: ConfigState, action: ConfigAction): ConfigState {
  switch (action.type) {
    case 'load-start':
      return { kind: 'loading' }
    case 'load-failed':
      return { kind: 'failed', message: action.message }
    case 'load-ok':
      return {
        kind: 'ready',
        current: action.value,
        draft: draftOf(action.value),
        save: { kind: 'idle' },
      }
    case 'edit':
      if (state.kind !== 'ready' || state.save.kind === 'saving') return state
      return {
        ...state,
        draft: { ...state.draft, [action.key]: action.value },
        save: { kind: 'idle' },
      }
    case 'save-start':
      if (state.kind !== 'ready') return state
      return { ...state, save: { kind: 'saving' } }
    case 'save-ok':
      return {
        kind: 'ready',
        current: action.value,
        draft: draftOf(action.value),
        save: { kind: 'saved' },
      }
    case 'save-failed':
      if (state.kind !== 'ready') return state
      return { ...state, save: { kind: 'failed', message: action.message } }
  }
}

export interface ConfigController {
  readonly state: ConfigState
  readonly parsed: ConfigParsed
  readonly dirty: boolean
  readonly retryLoad: () => void
  readonly editField: (key: ConfigFieldKey, value: string) => void
  readonly submit: () => void
}

export function useConfigSettings({
  config,
  saveConfig,
}: {
  readonly config: ConfigDeps['config']
  readonly saveConfig: ConfigDeps['saveConfig']
}): ConfigController {
  const [state, dispatch] = useReducer(reduceConfigState, { kind: 'loading' })
  const [reloadTick, reload] = useReducer((n: number) => n + 1, 0)
  const aliveRef = useRef(true)
  const savingRef = useRef(false)

  useEffect(() => {
    aliveRef.current = true
    const controller = new AbortController()
    savingRef.current = false
    dispatch({ type: 'load-start' })
    void config(controller.signal)
      .then((outcome) => {
        if (!aliveRef.current || controller.signal.aborted) return
        if (!outcome.ok) {
          dispatch({ type: 'load-failed', message: outcome.failure.message })
          return
        }
        dispatch({ type: 'load-ok', value: outcome.value })
      })
      .catch((error: unknown) => {
        if (!aliveRef.current || controller.signal.aborted) return
        dispatch({ type: 'load-failed', message: error instanceof Error ? error.message : String(error) })
      })
    return () => {
      aliveRef.current = false
      controller.abort()
    }
  }, [config, reloadTick])

  const parsed: ConfigParsed = state.kind === 'ready' ? parseConfigDraft(state.draft) : { ok: false, bad: null }
  const dirty =
    state.kind === 'ready' && parsed.ok && CONFIG_FIELDS.some(({ key }) => parsed.value[key] !== state.current[key])

  const submit = (): void => {
    // 同步锁防连击，表单回车绕得过 disabled 时仍不发出第二趟；未改动也不重启后端。
    if (savingRef.current || state.kind !== 'ready' || !parsed.ok || !dirty) return
    savingRef.current = true
    dispatch({ type: 'save-start' })
    void saveConfig(parsed.value)
      .then((outcome) => {
        if (!aliveRef.current) return
        if (!outcome.ok) {
          dispatch({ type: 'save-failed', message: outcome.failure.message })
          return
        }
        dispatch({ type: 'save-ok', value: outcome.value })
      })
      .catch((error: unknown) => {
        if (!aliveRef.current) return
        dispatch({ type: 'save-failed', message: error instanceof Error ? error.message : String(error) })
      })
      .finally(() => {
        savingRef.current = false
      })
  }

  return {
    state,
    parsed,
    dirty,
    retryLoad: reload,
    editField: (key, value) => dispatch({ type: 'edit', key, value }),
    submit,
  }
}
