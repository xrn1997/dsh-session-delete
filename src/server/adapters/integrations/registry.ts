import { createHash } from 'node:crypto'
import { IM_CHANNELS, INTEGRATION_CATALOG, type IntegrationProvider } from '../../../shared/integration-catalog.js'
import { mapLimit } from '../../services/domain/map-limit.js'
import { annotations, chatImports } from './annotations.js'
import { auraBot, dshIm } from './bindings.js'
import { dsBot } from './ds-bot.js'
import { type IntegrationGroup, type IntegrationSource, opaqueId } from './model.js'
import { directoryLookup, instances, MAX_INDEX_BYTES, readIndex, statIndex } from './snapshot.js'

interface Layout {
  provider: IntegrationProvider
  id: string
  label: string
  dir: string
  file: string
  parse: (value: unknown) => IntegrationGroup[]
  multiple?: boolean
}

function product(provider: IntegrationProvider, variant?: string, suffix?: string) {
  const { label } = INTEGRATION_CATALOG[provider]
  return {
    provider,
    id: variant ? `${provider}-${variant}` : provider,
    label: suffix ? `${label} · ${suffix}` : label,
  }
}
const canvas = 'plugins-data/aurabot/canvas'
const metadata: Layout[] = [
  {
    ...product('hkkz9522-session-manager'),
    dir: 'dsh-session-manager',
    file: 'annotations.v1.json',
    parse: annotations,
  },
  { ...product('dsh-chat-import'), dir: 'dsh-chat-import', file: 'imports.json', parse: chatImports },
]
const bindings: Layout[] = [
  { ...product('ds-bot'), dir: 'bot', file: 'state.json', parse: dsBot },
  { ...product('dsh-aurabot'), dir: `${canvas}/mappings`, file: 'sessions.json', parse: auraBot },
  {
    ...product('dsh-aurabot', 'persona', 'Persona'),
    dir: `${canvas}/mappings/personas`,
    file: 'sessions.json',
    parse: auraBot,
    multiple: true,
  },
  { ...product('dsh-aurabot', 'legacy', 'Legacy'), dir: canvas, file: 'sessions.json', parse: auraBot },
  {
    ...product('dsh-im', 'feishu-legacy', 'Feishu · Legacy'),
    dir: 'integrations/dsh-feishu',
    file: 'state.json',
    parse: dshIm,
  },
  // https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/plugin-src/host/channels/qq/production.mjs#L38-L44
  // 每个渠道独立登记。微信的 state.json 混有 contextTokens，排除整个渠道。
  ...Object.entries(IM_CHANNELS).map(([key, name]) => ({
    ...product('dsh-im', key, name),
    dir: `integrations/dsh-${key}/bots`,
    file: 'state.json',
    parse: dshIm,
    multiple: true,
  })),
]

async function scan(directory: ReturnType<typeof directoryLookup>, layout: Layout) {
  const dirs = layout.dir.split('/')
  const names = layout.multiple ? await instances(directory, dirs) : ['']
  if (!names) return [{ layout, dirs, index: 'unreadable' as const }]
  return mapLimit(names, 8, async (name, i) => {
    const parts = name ? [...dirs, name] : dirs
    const instance = name
      ? { ...layout, id: `${layout.id}-${opaqueId(name)}`, label: `${layout.label} #${i + 1}` }
      : layout
    return { layout: instance, dirs: parts, index: await statIndex(directory, parts, layout.file) }
  })
}

export async function probeIntegrations(home: string): Promise<IntegrationProvider[]> {
  const directory = directoryLookup(home)
  const detected = new Set<IntegrationProvider>()
  for (const layout of [...bindings, ...metadata]) {
    if (detected.has(layout.provider)) continue
    if ((await scan(directory, layout)).some(({ index }) => index !== 'missing')) detected.add(layout.provider)
  }
  return [...detected]
}

export async function integrationStamp(home: string): Promise<string> {
  const directory = directoryLookup(home)
  const hash = createHash('sha256')
  const batches = await mapLimit(bindings, 4, (layout) => scan(directory, layout))
  for (const {
    layout: { id },
    index,
  } of batches.flat()) {
    hash.update(JSON.stringify([id, typeof index === 'string' ? index : index.stamp]))
  }
  return hash.digest('hex')
}

/** 列表限制整批大小。写前逐个消费绑定来源，只受单文件和实例限制，不能让前面的索引挤掉后面的保护。 */
async function* readSources(
  home: string,
  scope: 'bindings' | 'all',
  signal?: AbortSignal,
): AsyncGenerator<IntegrationSource> {
  const directory = directoryLookup(home)
  let remaining = scope === 'all' ? 32 * 1024 * 1024 : Infinity
  let remainingMembers = scope === 'all' ? 25_000 : Infinity
  for (const source of scope === 'bindings' ? bindings : [...bindings, ...metadata]) {
    signal?.throwIfAborted()
    for (const { layout, dirs, index } of await scan(directory, source)) {
      signal?.throwIfAborted()
      if (index === 'missing') continue
      const { id, label, provider } = layout
      let status: IntegrationSource['status'] = 'unreadable'
      let groups: IntegrationGroup[] = []
      if (index !== 'unreadable' && index.size <= Math.min(remaining, MAX_INDEX_BYTES) && remainingMembers > 0) {
        try {
          remaining -= index.size
          const data = await readIndex(home, dirs, layout.file, index)
          status = 'unsupported'
          const parsed = layout.parse(data)
          if (new Set(parsed.map((group) => group.id)).size !== parsed.length) throw new Error()
          const count = parsed.reduce((sum, group) => sum + group.members.length, 0)
          if (count > remainingMembers) throw new Error()
          remainingMembers -= count
          groups = parsed.map((group) => ({ ...group, id: `${id}-${group.id}` }))
          status = 'ok'
        } catch {
          // 只报告阶段，底层错误可能含绝对路径、账号、消息或其他私有数据。
        }
      }
      const resultSource: IntegrationSource = { id, label, provider, status, groups }
      // 只保留文件身份，避免缓存含账号和令牌的原始数据。
      if (status === 'ok' && index !== 'unreadable')
        resultSource.current = indexCheck(home, dirs, layout.file, index.stamp)
      yield resultSource
    }
  }
}

export function bindingSources(home: string) {
  return readSources(home, 'bindings')
}

export async function readIntegrations(home: string, signal?: AbortSignal): Promise<IntegrationSource[]> {
  const result: IntegrationSource[] = []
  for await (const source of readSources(home, 'all', signal)) result.push(source)
  return result
}

function indexCheck(home: string, dirs: string[], file: string, stamp: string) {
  return async () => {
    const current = await statIndex(directoryLookup(home), dirs, file)
    return typeof current !== 'string' && current.stamp === stamp
  }
}
