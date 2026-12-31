import { createHash } from 'node:crypto'
import { z } from 'zod'
import { IM_CHANNELS, INTEGRATION_CATALOG, type IntegrationProvider } from '../../../shared/integration-catalog.js'
import { bareSessionId } from '../../services/domain/closure.js'
import { mapLimit } from '../../services/domain/map-limit.js'
import { isAbsentPath } from '../ports/fs-port.js'
import { annotations, chatImports, workspaceArchives } from './annotations.js'
import { botGroups, botMainSessions, botSessionRemovals, botSupergroups } from './botgroup.js'
import { auraBot, auraReceipts, createAuraBotReader, dshIm } from './bindings.js'
import { dsBot, dsBotPrivacy } from './ds-bot.js'
import { type IntegrationGroup, type IntegrationSource, createBoundedCache, opaqueId } from './model.js'
import { installations, type Installations } from './profiles.js'
import { directoryLookup, instances, MAX_INDEX_BYTES, readIndex, statIndex } from '../ports/safe-snapshot.js'
import { qingzhouArchive } from './storage-indexes.js'

interface Layout {
  provider: IntegrationProvider
  id: string
  label: string
  dir: string
  file: string
  parse: (value: unknown) => IntegrationGroup[]
  multiple?: boolean | 'canvas'
  annotationOnly?: boolean
  withReceipts?: boolean
}

function product(provider: IntegrationProvider, variant?: string, suffix?: string) {
  const { label } = INTEGRATION_CATALOG[provider]
  return {
    provider,
    id: variant ? `${provider}-${variant}` : provider,
    label: suffix ? `${label} · ${suffix}` : label,
  }
}
const auraRoot = 'plugins-data/aurabot'
const canvas = `${auraRoot}/canvas`
const botState = { ...product('ds-bot'), dir: 'bot', file: 'state.json', parse: dsBot }

/** 未创建索引也是一种状态。清单返回后新出现的私密归档同样使旧预览失效。 */
export async function privacyStamp(home: string) {
  const index = await statIndex(directoryLookup(home), [botState.dir], botState.file)
  return typeof index === 'string' ? index : index.stamp
}

export interface DsBotIndex {
  readonly status: 'ok' | 'missing' | 'unreadable' | 'unsupported'
  readonly stamp: string
  readonly label: string
  readonly groups: readonly IntegrationGroup[]
}

/** 摘要候选直读 DS-Bot。跨来源归属另查分发器的绑定保护快照。 */
export async function readDsBotIndex(home: string, signal?: AbortSignal): Promise<DsBotIndex> {
  const index = await statIndex(directoryLookup(home), [botState.dir], botState.file)
  if (index === 'missing' || index === 'unreadable')
    return { status: index, stamp: index, label: botState.label, groups: [] }
  if (index.size > MAX_INDEX_BYTES)
    return { status: 'unreadable', stamp: index.stamp, label: botState.label, groups: [] }
  signal?.throwIfAborted()
  let data: unknown
  try {
    data = await readIndex(home, [botState.dir], botState.file, index)
  } catch {
    return { status: 'unreadable', stamp: index.stamp, label: botState.label, groups: [] }
  }
  signal?.throwIfAborted()
  try {
    const parsed = botState.parse(data)
    if (new Set(parsed.map((group) => group.id)).size !== parsed.length) throw new Error()
    if (parsed.reduce((sum, group) => sum + group.members.length, 0) > 25_000) throw new Error()
    return {
      status: 'ok',
      stamp: index.stamp,
      label: botState.label,
      groups: parsed.map((group) => ({ ...group, id: `${botState.id}-${group.id}` })),
    }
  } catch {
    return { status: 'unsupported', stamp: index.stamp, label: botState.label, groups: [] }
  }
}
const metadata: Layout[] = [
  {
    ...product('hkkz9522-session-manager'),
    dir: 'dsh-session-manager',
    file: 'annotations.v1.json',
    parse: annotations,
    annotationOnly: true,
  },
  {
    ...product('hkkz9522-session-manager', 'workspaces', 'Workspaces'),
    dir: 'dsh-session-manager',
    file: 'workspace-archives.v1.json',
    parse: workspaceArchives,
    annotationOnly: true,
  },
  { ...product('dsh-chat-import'), dir: 'dsh-chat-import', file: 'imports.json', parse: chatImports },
]
const botStores: Layout[] = (
  [
    ['main_session', 'Bot', botMainSessions],
    ['groups', 'Groups', botGroups],
    ['session_removal', 'Recovery', botSessionRemovals],
    ['supergroup', 'Supergroup', botSupergroups],
  ] as const
).map(([name, label, parse]) => ({
  ...product('dsh-bot-recovery', name, label),
  dir: 'storages',
  file: `dsh_bot_${name}.json`,
  parse,
}))
const imBindings: Layout[] = [
  {
    ...product('dsh-im', 'feishu-legacy', 'Feishu · Legacy'),
    dir: 'integrations/dsh-feishu',
    file: 'state.json',
    parse: dshIm,
  },
  // https://github.com/xmanrui/dsh-im/blob/608e46cfd8706754b518f9452ab912c60b88abae/plugin-src/host/channels/qq/production.mjs#L38-L44
  // 只登记确定的渠道。微信和邮件状态文件混有凭据，排除整个渠道。
  ...Object.entries(IM_CHANNELS).map(([key, name]) => ({
    ...product('dsh-im', key, name),
    dir: `integrations/dsh-${key}/bots`,
    file: 'state.json',
    parse: dshIm,
    multiple: true,
  })),
]

// https://github.com/aureth-labs/dsh-aurabot/blob/2fc73247b8469646faa16d285fd68dad14b19d93/src/core/store/import-version.ts#L24-L85
// V2 升级会复制并保留旧目录。只在新目录尚未就绪且旧版布局标记存在时选旧根，不读配置内容。
async function auraV2Mappings(directory: ReturnType<typeof directoryLookup>) {
  const current = `${auraRoot}/v2/mappings`
  try {
    await directory(current.split('/'))
  } catch (error) {
    if (!isAbsentPath(error)) return current
    const marker = (root: string) => statIndex(directory, [...root.split('/'), 'config'], '.layout-v2')
    if (typeof (await marker(auraRoot)) === 'object' && (await marker(`${auraRoot}/v2`)) === 'missing')
      return `${auraRoot}/mappings`
  }
  return current
}

async function sourceLayouts(directory: ReturnType<typeof directoryLookup>): Promise<Layout[]> {
  const auraV2 = await auraV2Mappings(directory)
  const v2 = createAuraBotReader()
  const main = createAuraBotReader()
  const legacyV2 = createAuraBotReader()
  const legacyCanvas = createAuraBotReader()
  const layouts: Layout[] = [
    botState,
    { ...product('dsh-aurabot', 'v2', 'V2'), dir: auraV2, file: 'sessions.json', parse: v2.main, withReceipts: true },
    {
      ...product('dsh-aurabot', 'v2-persona', 'V2 · Persona'),
      dir: `${auraV2}/personas`,
      file: 'sessions.json',
      parse: v2.persona,
      multiple: true,
    },
    {
      ...product('dsh-aurabot', 'v2-legacy', 'V2 · Legacy'),
      dir: `${auraRoot}/v2`,
      file: 'sessions.json',
      parse: legacyV2.main,
      withReceipts: true,
    },
    {
      ...product('dsh-aurabot', 'v2-legacy-persona', 'V2 · Legacy · Persona'),
      dir: `${auraRoot}/v2/persona-data`,
      file: 'sessions.json',
      parse: legacyV2.persona,
      multiple: true,
    },
    {
      ...product('dsh-aurabot', undefined, 'Canvas'),
      dir: `${canvas}/mappings`,
      file: 'sessions.json',
      parse: main.main,
      withReceipts: true,
    },
    {
      ...product('dsh-aurabot', 'persona', 'Persona'),
      dir: `${canvas}/mappings/personas`,
      file: 'sessions.json',
      parse: main.persona,
      multiple: true,
    },
    {
      ...product('dsh-aurabot', 'legacy', 'Canvas · Legacy'),
      dir: canvas,
      file: 'sessions.json',
      parse: legacyCanvas.main,
      withReceipts: true,
    },
    {
      ...product('dsh-aurabot', 'legacy-persona', 'Canvas · Legacy · Persona'),
      dir: `${canvas}/persona-data`,
      file: 'sessions.json',
      parse: legacyCanvas.persona,
      multiple: true,
    },
    {
      ...product('dsh-aurabot', 'instance', 'Canvas · Chat'),
      dir: `${canvas}/data/instances`,
      file: 'sessions.json',
      parse: auraBot,
      withReceipts: true,
      multiple: 'canvas',
    },
    {
      ...product('dsh-aurabot', 'instance-legacy', 'Canvas · Chat · Legacy'),
      dir: `${canvas}/data/plugins/@aurabot-plugin/chat/instances`,
      file: 'sessions.json',
      parse: auraBot,
      withReceipts: true,
      multiple: true,
    },
    {
      ...product('dsh-aurabot', 'instance-flat', 'Canvas · Chat · Legacy'),
      dir: `${canvas}/modules-data/chat/instances`,
      file: 'sessions.json',
      parse: auraBot,
      withReceipts: true,
      multiple: true,
    },
    ...imBindings,
    ...botStores,
    {
      ...product('dsh-qingzhou', 'index', 'Index'),
      dir: 'storages/dsh-light-guard',
      file: 'archive-index.json',
      parse: qingzhouArchive,
    },
    ...metadata,
  ]
  // 回执最后读，避免挤占正式映射的清单额度。和映射共用目录及实例归属检查。
  const receipts = layouts
    .filter((layout) => layout.withReceipts)
    .map((layout) => ({
      ...layout,
      id: layout.id + '-receipts',
      file: 'owned-sessions.jsonl',
      parse: auraReceipts,
      annotationOnly: true,
    }))
  return [...layouts, ...receipts]
}

// https://github.com/aureth-labs/dsh-aurabot/blob/814e1bb426d0d44f4ba48af6e57c6e22ccc9720c/src/core/store/instance-data.ts#L22-L46
// 副实例空间属于多个模块。只按 UUID 枚举，先验证归属再打开映射，两个文件同时参与身份复核。
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u
const ownerSchema = z.object({ packageName: z.string() })
const ownerCache = createBoundedCache<{ stamp: string; isChat: boolean }>(256)
type Index = Awaited<ReturnType<typeof statIndex>>
interface Scanned {
  layout: Layout
  dirs: string[]
  index: Index
  owner?: Index
}
async function scan(home: string, directory: ReturnType<typeof directoryLookup>, layout: Layout): Promise<Scanned[]> {
  const dirs = layout.dir.split('/')
  const names = layout.multiple ? await instances(directory, dirs) : ['']
  if (!names) return [{ layout, dirs, index: 'unreadable' as const }]
  const canvas = layout.multiple === 'canvas'
  return mapLimit(canvas ? names.filter((name) => uuid.test(name)) : names, 8, async (name, i) => {
    const parts = name ? [...dirs, name] : dirs
    const instance = name
      ? { ...layout, id: `${layout.id}-${opaqueId(name)}`, label: `${layout.label} #${i + 1}` }
      : layout
    const target = canvas ? [...parts, 'data'] : parts
    const index = await statIndex(directory, target, layout.file)
    if (canvas && index !== 'missing') {
      const owner = await statIndex(directory, parts, 'owner.json')
      try {
        if (typeof owner === 'string' || owner.size > 4096) throw new Error()
        const cached = ownerCache.get(owner.path)
        let isChat: boolean
        if (cached && cached.stamp === owner.stamp) {
          isChat = cached.isChat
        } else {
          const data = await readIndex(home, parts, 'owner.json', owner)
          isChat = ownerSchema.parse(data).packageName === '@aurabot-plugin/chat'
          ownerCache.set(owner.path, { stamp: owner.stamp, isChat })
        }
        if (!isChat) return { layout: instance, dirs: target, index: 'missing' as const }
        return { layout: instance, dirs: target, index, owner }
      } catch {
        return { layout: instance, dirs: target, index: 'unreadable' as const, owner }
      }
    }
    return { layout: instance, dirs: target, index }
  })
}

export async function probeIntegrations(home: string): Promise<IntegrationProvider[]> {
  const directory = directoryLookup(home)
  const detected = new Set<IntegrationProvider>()
  for (const layout of await sourceLayouts(directory)) {
    if (detected.has(layout.provider)) continue
    if ((await scan(home, directory, layout)).some(({ index }) => index !== 'missing')) detected.add(layout.provider)
  }
  return [...detected]
}

export async function integrationStamp(home: string, profiles?: Installations): Promise<string> {
  const directory = directoryLookup(home)
  const hash = createHash('sha256')
  hash.update((profiles ?? (await installations(home, directory))).stamp)
  const batches = await mapLimit(await sourceLayouts(directory), 8, (layout) => scan(home, directory, layout))
  for (const {
    layout: { id },
    index,
    owner,
  } of batches.flat()) {
    hash.update(
      JSON.stringify([
        id,
        typeof index === 'string' ? index : index.stamp,
        typeof owner === 'object' ? owner.stamp : owner,
      ]),
    )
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
  const auraIds = new Set<string>()
  for (const source of await sourceLayouts(directory)) {
    if (scope === 'bindings' && source.annotationOnly) continue
    signal?.throwIfAborted()
    for (const { layout, dirs, index, owner } of await scan(home, directory, source)) {
      signal?.throwIfAborted()
      if (index === 'missing') continue
      const { id, label, provider } = layout
      let status: IntegrationSource['status'] = 'unreadable'
      let privacyUnknown = provider === 'ds-bot'
      let groups: IntegrationGroup[] = []
      let data: unknown
      if (index !== 'unreadable' && index.size <= Math.min(remaining, MAX_INDEX_BYTES) && remainingMembers > 0) {
        try {
          remaining -= index.size
          data = await readIndex(home, dirs, layout.file, index)
          if (owner !== undefined) {
            const check = await statIndex(directoryLookup(home), dirs.slice(0, -1), 'owner.json')
            if (typeof owner === 'string' || typeof check === 'string' || check.stamp !== owner.stamp) throw new Error()
          }
          status = 'unsupported'
          const parsed = layout.parse(data)
          if (new Set(parsed.map((group) => group.id)).size !== parsed.length) throw new Error()
          if (scope === 'all' && provider === 'dsh-aurabot') {
            for (const group of parsed) {
              if (layout.annotationOnly)
                group.members = group.members.filter((member) => !auraIds.has(bareSessionId(member.sessionId)))
              for (const member of group.members) auraIds.add(bareSessionId(member.sessionId))
            }
            if (layout.annotationOnly && parsed.every((group) => !group.members.length)) continue
          }
          const count = parsed.reduce((sum, group) => sum + group.members.length, 0)
          if (count > remainingMembers) throw new Error()
          remainingMembers -= count
          groups = parsed.map((group) => ({ ...group, id: `${id}-${group.id}` }))
          status = 'ok'
          privacyUnknown = false
        } catch {
          // 只报告阶段，底层错误可能含绝对路径、账号、消息或其他私有数据。
          if (privacyUnknown) {
            const retained = dsBotPrivacy(data)
            if (retained) {
              privacyUnknown = false
              groups = retained
            }
          }
        }
      }
      const resultSource: IntegrationSource = { id, label, provider, status, groups }
      if (privacyUnknown) resultSource.privacyUnknown = true
      if (layout.annotationOnly) resultSource.annotationOnly = true
      // 只保留文件身份，避免缓存含账号和令牌的原始数据。
      if (status === 'ok' && index !== 'unreadable')
        resultSource.current = indexCheck(
          home,
          dirs,
          layout.file,
          index.stamp,
          typeof owner === 'object' ? owner.stamp : undefined,
        )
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

function indexCheck(home: string, dirs: string[], file: string, stamp: string, ownerStamp?: string) {
  return async () => {
    const directory = directoryLookup(home)
    if (ownerStamp !== undefined) {
      const owner = await statIndex(directory, dirs.slice(0, -1), 'owner.json')
      if (typeof owner === 'string' || owner.stamp !== ownerStamp) return false
    }
    const current = await statIndex(directory, dirs, file)
    return typeof current !== 'string' && current.stamp === stamp
  }
}
