import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { freemem, totalmem } from 'node:os'
import { posix } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/**
 * La mémoire dont ce serveur dispose vraiment, sur toute plateforme : ce qu'admettre une
 * session de plus coûterait, et ce que Services montre (#310).
 *
 * Sous Linux, la plus serrée des deux : la machine (`MemAvailable`), et la limite du
 * cgroup où tourne le serveur ou l'un de ses parents (le pod Kubernetes, le conteneur
 * Docker, l'unité systemd à `MemoryMax`). Dépasser celle-ci, c'est l'OOMKill du pod
 * entier, même quand le nœud a de la place.
 */
export interface MemoryBudget {
  total: number
  available: number
  /** Une limite de cgroup, plus basse que la machine, fixe `total`. */
  limited: boolean
}

/** Ce qu'un cgroup dit de sa mémoire : sa limite, son usage, sa part de cache rendable. */
export interface CgroupMemory {
  /** Null sans limite (`max`, ou la valeur géante de cgroup v1). */
  limit: number | null
  /** La mémoire de travail : l'usage moins le cache de fichiers inactif, comme le kubelet. */
  workingSet: number
}

/** Au-delà, cgroup v1 dit « sans limite » (le plus grand multiple de page d'un int64). */
const NO_LIMIT = 2 ** 60

/**
 * Les fichiers d'un cgroup, v2 (`memory.max`, `memory.current`) ou v1
 * (`memory.limit_in_bytes`, `memory.usage_in_bytes`), avec leur `memory.stat`.
 */
export function cgroupMemoryOf(limit: string, usage: string, stat: string): CgroupMemory | null {
  const used = Number(usage.trim())
  if (!usage.trim() || !Number.isFinite(used)) return null
  const raw = limit.trim()
  const bytes = Number(raw)
  const inactive = Number(/^(?:total_)?inactive_file (\d+)$/m.exec(stat)?.[1] ?? 0)
  return {
    limit: raw === '' || raw === 'max' || !Number.isFinite(bytes) || bytes >= NO_LIMIT ? null : bytes,
    workingSet: Math.max(0, used - inactive),
  }
}

/** La plus serrée des limites : la machine, puis chaque cgroup qui en pose une. */
export function budgetOf(machine: { total: number; available: number }, cgroups: readonly (CgroupMemory | null)[]): MemoryBudget {
  let { total, available } = machine
  let limited = false
  for (const cgroup of cgroups) {
    if (!cgroup || cgroup.limit === null) continue
    available = Math.min(available, Math.max(0, cgroup.limit - cgroup.workingSet))
    if (cgroup.limit < total) {
      total = cgroup.limit
      limited = true
    }
  }
  return { total, available: Math.min(available, total), limited }
}

/** `vm_stat` de macOS : ce que le système rend sans swapper (libre, inactif, spéculatif, purgeable). */
export function darwinAvailable(vmStat: string): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1] ?? 0)
  if (!page) return null
  const pages = (name: string) => Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, 'm').exec(vmStat)?.[1] ?? 0)
  return (pages('free') + pages('inactive') + pages('speculative') + pages('purgeable')) * page
}

function meminfo(text: string, key: string): number {
  return Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(text)?.[1] ?? 0) * 1024
}

const read = (path: string) => readFile(path, 'utf8').catch(() => '')

/** Le cgroup v2 du serveur et ses parents, du plus proche à la racine. */
async function cgroupsV2(): Promise<(CgroupMemory | null)[]> {
  const own = /^0::(.*)$/m.exec(await read('/proc/self/cgroup'))?.[1]
  if (own === undefined) return []
  const found: (CgroupMemory | null)[] = []
  for (let dir = posix.normalize(own); ; dir = posix.dirname(dir)) {
    const base = posix.join('/sys/fs/cgroup', dir)
    const [limit, usage, stat] = await Promise.all([read(`${base}/memory.max`), read(`${base}/memory.current`), read(`${base}/memory.stat`)])
    found.push(cgroupMemoryOf(limit, usage, stat))
    if (dir === '/' || dir === '.') return found
  }
}

/** cgroup v1 : seulement à la racine du contrôleur, ce qu'un conteneur y voit de lui. */
async function cgroupV1(): Promise<CgroupMemory | null> {
  const base = '/sys/fs/cgroup/memory'
  const [limit, usage, stat] = await Promise.all([read(`${base}/memory.limit_in_bytes`), read(`${base}/memory.usage_in_bytes`), read(`${base}/memory.stat`)])
  return cgroupMemoryOf(limit, usage, stat)
}

export async function readMemoryBudget(platform: NodeJS.Platform = process.platform): Promise<MemoryBudget> {
  if (platform === 'linux') {
    const info = await read('/proc/meminfo')
    const machine = info
      ? { total: meminfo(info, 'MemTotal'), available: meminfo(info, 'MemAvailable') }
      : { total: totalmem(), available: freemem() }
    const v2 = await cgroupsV2()
    return budgetOf(machine, v2.some(Boolean) ? v2 : [await cgroupV1()])
  }
  if (platform === 'darwin') {
    // `freemem` n'y compte que les pages libres : la moitié de la mémoire rendable au mieux.
    const available = await run('vm_stat', [], { timeout: 5_000 }).then(({ stdout }) => darwinAvailable(stdout), () => null)
    return { total: totalmem(), available: available ?? freemem(), limited: false }
  }
  return { total: totalmem(), available: freemem(), limited: false }
}
