/**
 * `/config` 写支：写口对未知键仍回 400；写回只覆盖三只旋钮，`current` 里本版本不认识的键原样带回（ADR-0111）。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_CONFIG } from '../../../../src/server/config.js'
import { type ConfigRouteDeps, readOrSaveConfig } from '../../../../src/server/services/verbs/config.js'

describe('/config 写支', () => {
  it('写回保留 current 里的未知键：只覆盖三只旋钮，不删本版本不认识的键', async () => {
    let written: Record<string, unknown> | undefined
    const deps: ConfigRouteDeps = {
      config: DEFAULT_CONFIG,
      entry: {},
      configEditor: {
        async edit(_entry, change) {
          written = change({ legacyKey: 1, orphanPreviewLimit: 200 })
        },
      },
    }
    const next = await readOrSaveConfig(deps, { orphanPreviewLimit: 10 })
    expect(next).toEqual({ ...DEFAULT_CONFIG, orphanPreviewLimit: 10 })
    // 三只旋钮被覆盖成归一值；`legacyKey`（本版本不认识）原样留在写回值里。
    expect(written).toEqual({ legacyKey: 1, ...next })
  })

  it('写口仍拒收未知键（400），不碰编辑器', async () => {
    let edited = false
    const deps: ConfigRouteDeps = {
      config: DEFAULT_CONFIG,
      entry: {},
      configEditor: {
        async edit() {
          edited = true
        },
      },
    }
    await expect(Promise.resolve(readOrSaveConfig(deps, { nope: 1 }))).rejects.toMatchObject({ httpStatus: 400 })
    expect(edited).toBe(false)
  })
})
