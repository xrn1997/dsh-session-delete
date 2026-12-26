/**
 * DSH 的 pnpm 依赖和启用清单属于 profile，会话和第三方索引属于 home。
 * 不启动或加载插件，只核对各份清单及已知包入口。禁用、残留联接、安装中的证据都不能算卸载。
 */
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { IntegrationProvider } from '../../../shared/integration-catalog.js'
import type { IntegrationSourceWire } from '../../../shared/wire.js'
import { mapLimit } from '../../services/domain/map-limit.js'
import { isAbsentPath } from '../ports/fs-port.js'
import { directoryLookup, instances, readIndex, statIndex } from './snapshot.js'

const packages: Record<IntegrationProvider, string[]> = {
  'ds-bot': ['ds-bot'],
  'dsh-aurabot': ['dsh-aurabot-qq', 'dsh-aurabot'],
  'dsh-im': ['@xmanrui/dsh-im', 'dsh-im'],
  'dsh-qingzhou': ['dsh-qingzhou', 'dsh-light-guard'],
  'dsh-bot-recovery': ['dsh-botgroup', 'dsh-bot'],
  'hkkz9522-session-manager': ['dsh-session-manager', '@dsh-external/dsh-session-manager'],
  'dsh-chat-import': ['dsh-chat-import'],
}
const names = [...new Set(Object.values(packages).flat())]
const dependencies = z.record(z.string().min(1), z.string()).optional()
const manifest = z
  .object({
    dependencies,
    peerDependencies: dependencies,
    optionalDependencies: dependencies,
    devDependencies: dependencies,
    dsh: z.object({ profile: z.object({ bundles: z.array(z.string().min(1)) }).optional() }).optional(),
  })
  .refine((p) => p.dependencies !== undefined || p.dsh?.profile !== undefined)

type Installation = IntegrationSourceWire['installation']
export interface Installations {
  stamp: string
  status: (provider: IntegrationProvider) => Installation
}

const manifestCache = new Map<string, { stamp: string; matches: string[]; complete: boolean }>()

function cacheManifest(path: string, value: { stamp: string; matches: string[]; complete: boolean }) {
  if (manifestCache.size >= 128 && !manifestCache.has(path)) manifestCache.clear()
  manifestCache.set(path, value)
}

async function profile(home: string, dir: ReturnType<typeof directoryLookup>, name: string) {
  const parts = ['profiles', name]
  const index = await statIndex(dir, parts, 'package.json')
  const installed = new Set<string>()
  let complete = false
  if (typeof index === 'object' && index.size <= 512 * 1024) {
    const cached = manifestCache.get(index.path)
    if (cached && cached.stamp === index.stamp) {
      for (const pkg of cached.matches) installed.add(pkg)
      complete = cached.complete
    } else {
      try {
        const data = manifest.parse(await readIndex(home, parts, 'package.json', index))
        // 宿主 dsh-app-boot 的 profileDependencyNames 也把 peer 纳入可解析清单。
        for (const deps of [
          data.dependencies,
          data.devDependencies,
          data.optionalDependencies,
          data.peerDependencies,
        ]) {
          for (const [key, value] of Object.entries(deps ?? {})) {
            installed.add(key)
            const alias = /^npm:((?:@[^/]+\/)?[^@/]+)(?:@|$)/u.exec(value)?.[1]
            if (alias) installed.add(alias)
          }
        }
        for (const bundle of data.dsh?.profile?.bundles ?? []) installed.add(bundle)
        complete = true
        cacheManifest(index.path, {
          stamp: index.stamp,
          matches: names.filter((pkg) => installed.has(pkg)),
          complete: true,
        })
      } catch {
        // 不传播可能含路径或私有依赖信息的异常。
      }
    }
  }
  // 只查固定包名入口本身。pnpm 常用链接，绝不沿链接读取包代码或外部目录。
  await mapLimit(names, 4, async (pkg) => {
    if (installed.has(pkg)) return
    const segments = pkg.split('/')
    try {
      const parent = await dir([...parts, 'node_modules', ...segments.slice(0, -1)])
      await lstat(join(parent, segments.at(-1) ?? pkg))
      installed.add(pkg)
    } catch (error) {
      if (!isAbsentPath(error)) complete = false
    }
  })
  const matches = names.filter((pkg) => installed.has(pkg))
  return { name, complete, matches, file: typeof index === 'string' ? index : index.stamp }
}

export async function installations(
  home: string,
  dir: ReturnType<typeof directoryLookup> = directoryLookup(home),
): Promise<Installations> {
  const profiles = await instances(dir, ['profiles'])
  const records = await mapLimit(profiles ?? [], 4, (name) => profile(home, dir, name))
  const installed = new Set(records.flatMap((row) => row.matches))
  const complete = records.length > 0 && records.every((row) => row.complete)
  const stamp = createHash('sha256').update(JSON.stringify(records)).digest('hex')
  return {
    stamp,
    status: (id) =>
      packages[id].some((pkg) => installed.has(pkg)) ? 'installed' : complete ? 'uninstalled' : 'unknown',
  }
}
