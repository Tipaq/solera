import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, readFileSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join, posix } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { runnerHostEntry } from '../../runner-hosts/launcher.js'
import { CURRENT_VERSION } from '../../update/version.js'
import { verifyArchive } from '../../update/checksum.js'
import { AGENTS_MOUNT, type LinuxTarget } from './agents.js'

const run = promisify(execFile)

/**
 * Les préparations en cours, par dossier du cache, communes à toutes les instances : deux
 * environnements qui démarrent ensemble partagent le même téléchargement.
 */
const inFlight = new Map<string, Promise<void>>()

/**
 * La version de Node que Solera apporte dans les pods et les conteneurs pour y faire
 * tourner l'hôte de runner : celle du serveur (`Dockerfile`), pour que le bundle y
 * tourne comme chez lui.
 */
export const RUNNER_NODE_VERSION = 'v22.24.0'

/** Le temps laissé au téléchargement d'une archive de Node (une trentaine de mégaoctets). */
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000

/**
 * D'où vient le Node d'une cible : nodejs.org pour glibc, unofficial-builds pour musl
 * (Alpine), que le projet Node publie à part. Les deux publient un `SHASUMS256.txt`.
 */
export function nodeDistribution(version: string, target: LinuxTarget): { base: string; archive: string } {
  const name = `node-${version}-linux-${target.arch}${target.musl ? '-musl' : ''}`
  return {
    base: target.musl ? `https://unofficial-builds.nodejs.org/download/release/${version}` : `https://nodejs.org/dist/${version}`,
    archive: `${name}.tar.gz`,
  }
}

/** Où l'hôte se trouve dans un environnement, vu de l'intérieur. */
export interface RunnerBundlePaths {
  /** Le Node de la cible : `/opt/solera/agents/node/v22…-linux-x64/bin/node`. */
  node: string
  /** Le point d'entrée du bundle : `/opt/solera/agents/runner-host/<version>/main.js`. */
  entry: string
}

export interface RunnerBundleOptions {
  /** `dist/runner-host/` ; un test en passe un autre. */
  source?: string
  /** La version de Solera, qui nomme la copie du bundle. */
  version?: string
  /** Pour un téléchargement simulé. */
  fetch?: typeof fetch
}

/**
 * Ce qu'il faut pour lancer l'hôte de runner dans un pod ou un conteneur (#637) : un
 * Node pour la cible et le bundle `dist/runner-host/`, rangés dans le cache des CLI
 * (`<données>/container-agents/`), que pods et conteneurs montent déjà en lecture
 * seule à `/opt/solera/agents`. Rien à installer dans l'image, ni réseau, ni compilateur.
 *
 * Node est téléchargé au premier besoin, vérifié contre la somme SHA256 que sa
 * distribution publie, extrait à côté puis renommé : un téléchargement interrompu ne
 * laisse jamais un dossier que `ensure` prendrait pour complet. Le bundle est copié de
 * même, une fois par version de Solera et par contenu : un serveur mis à jour n'écrase
 * pas le bundle qu'un hôte encore vivant exécute.
 */
export class RunnerBundle {
  private bundleKey: string | null = null

  constructor(
    readonly root: string,
    private readonly options: RunnerBundleOptions = {},
  ) {}

  /** Le Node et le bundle d'une cible, vus de l'intérieur ; téléchargés ou copiés au besoin. */
  async ensure(target: LinuxTarget): Promise<RunnerBundlePaths> {
    const [node, entry] = await Promise.all([this.ensureNode(target), this.ensureBundle()])
    return { node, entry }
  }

  /** Le dossier de Node d'une cible, relatif à la racine du cache. */
  static nodeEntry(target: LinuxTarget, version = RUNNER_NODE_VERSION): string {
    return `${RunnerBundle.nodeBase(version)}-linux-${target.arch}${target.musl ? '-musl' : ''}`
  }

  /**
   * Le début commun des dossiers de Node d'une version, `node/v22.24.0` : un pod y ajoute
   * lui-même sa cible (`-linux-x64`, `-linux-arm64-musl`), qu'il est seul à connaître
   * avant que son hôte tourne (#652).
   */
  static nodeBase(version = RUNNER_NODE_VERSION): string {
    return posix.join('node', version)
  }

  async ensureNode(target: LinuxTarget): Promise<string> {
    const entry = RunnerBundle.nodeEntry(target)
    const inside = posix.join(AGENTS_MOUNT, entry, 'bin', 'node')
    if (existsSync(join(this.root, entry, 'bin', 'node'))) return inside
    await this.once(entry, () => this.downloadNode(entry, target))
    return inside
  }

  async ensureBundle(): Promise<string> {
    const entry = posix.join('runner-host', this.key())
    const inside = posix.join(AGENTS_MOUNT, entry, 'main.js')
    if (existsSync(join(this.root, entry, 'main.js'))) return inside
    await this.once(entry, () => this.copyBundle(entry))
    return inside
  }

  /** `dist/runner-host/`, à côté du serveur construit. */
  private source(): string {
    if (this.options.source) return this.options.source
    const entry = runnerHostEntry()
    if (entry.endsWith('.ts')) {
      throw new Error('The runner host bundle is not built: run `pnpm build` in apps/server to run it in a container.')
    }
    return dirname(entry)
  }

  /**
   * La version, et l'empreinte du point d'entrée : un `dev` reconstruit, ou deux builds
   * d'une même version, ne partagent pas leur copie. Le point d'entrée nomme ses morceaux
   * par leur contenu, il change avec eux.
   */
  private key(): string {
    if (this.bundleKey) return this.bundleKey
    const version = (this.options.version ?? CURRENT_VERSION).replace(/[^A-Za-z0-9._-]/g, '_')
    const main = readFileSync(join(this.source(), 'main.js'))
    this.bundleKey = `${version}-${createHash('sha256').update(main).digest('hex').slice(0, 12)}`
    return this.bundleKey
  }

  /** Deux sessions qui demandent la même entrée ensemble partagent son travail. */
  private once(entry: string, work: () => Promise<void>): Promise<void> {
    const key = join(this.root, entry)
    let pending = inFlight.get(key)
    if (!pending) {
      pending = work().finally(() => inFlight.delete(key))
      inFlight.set(key, pending)
    }
    return pending
  }

  private async copyBundle(entry: string): Promise<void> {
    const source = this.source()
    await this.staged(entry, async (staging) => {
      await cp(source, staging, { recursive: true, filter: (path) => !path.endsWith('.map') })
      if (!existsSync(join(staging, 'main.js'))) throw new Error(`${source} has no main.js.`)
    })
  }

  private async downloadNode(entry: string, target: LinuxTarget): Promise<void> {
    const fetchImpl = this.options.fetch ?? fetch
    const { base, archive } = nodeDistribution(RUNNER_NODE_VERSION, target)
    await this.staged(entry, async (staging) => {
      const sums = await fetchImpl(`${base}/SHASUMS256.txt`, { redirect: 'follow', signal: AbortSignal.timeout(60_000) })
      if (!sums.ok) throw new Error(`${base}/SHASUMS256.txt refused (HTTP ${sums.status}).`)
      const sumsText = await sums.text()
      const res = await fetchImpl(`${base}/${archive}`, { redirect: 'follow', signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
      if (!res.ok || !res.body) throw new Error(`${base}/${archive} refused (HTTP ${res.status}).`)
      const file = join(staging, archive)
      await pipeline(Readable.fromWeb(res.body as import('node:stream/web').ReadableStream), createWriteStream(file))
      // Rien n'est extrait d'une archive dont la somme ne correspond pas.
      await verifyArchive(file, archive, sumsText)
      await run('tar', ['-xzf', file, '--strip-components=1', '-C', staging], { timeout: DOWNLOAD_TIMEOUT_MS })
      await rm(file, { force: true })
      // Le Node d'une cible sert à l'hôte : ni npm ni les en-têtes de compilation.
      await rm(join(staging, 'include'), { recursive: true, force: true })
      await rm(join(staging, 'lib', 'node_modules'), { recursive: true, force: true })
      for (const tool of ['npm', 'npx', 'corepack']) await rm(join(staging, 'bin', tool), { force: true })
      if (!existsSync(join(staging, 'bin', 'node'))) throw new Error(`${archive} has no bin/node: its layout changed.`)
    })
  }

  /**
   * Remplit un dossier à côté, puis le renomme en `entry` une fois complet. Une entrée
   * arrivée entre-temps (un autre serveur, un autre process) est gardée telle quelle : un
   * hôte l'exécute peut-être déjà, et elle a le même contenu.
   */
  private async staged(entry: string, fill: (staging: string) => Promise<void>): Promise<void> {
    await mkdir(this.root, { recursive: true })
    const staging = await mkdtemp(join(this.root, '.staging-'))
    try {
      await fill(staging)
      const final = join(this.root, entry)
      await mkdir(dirname(final), { recursive: true })
      if (existsSync(final)) {
        await rm(staging, { recursive: true, force: true })
        return
      }
      try {
        await rename(staging, final)
      } catch (err) {
        // Arrivée entre la vérification et le renommage : la sienne vaut la nôtre.
        if (!existsSync(final)) throw err
        await rm(staging, { recursive: true, force: true })
      }
    } catch (err) {
      await rm(staging, { recursive: true, force: true })
      throw err
    }
  }
}
