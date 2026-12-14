import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parse as parseYaml } from 'yaml'
import type { DevcontainerTrustDto } from '@solera/protocol'
import { stripJsonc } from './managed.js'
import { ContainerRefusal } from './refusal.js'
import { composeFilesOf, devcontainerConfigOf } from './tools.js'

/**
 * La porte de confiance du `devcontainer.json` d'un dépôt (S2, #402).
 *
 * Démarrer un dev container exécute ce que le dépôt y a écrit : `initializeCommand` sur
 * l'hôte même, des `runArgs` ou des services docker-compose qui peuvent ouvrir l'hôte
 * (`--privileged`, le socket de Docker, `/` monté). Rien de cela ne part avant que le
 * propriétaire du projet ait dit faire confiance à ces fichiers, tels qu'ils sont : leur
 * empreinte est gardée, et le moindre changement redemande.
 *
 * Le `devcontainer.json` que Solera garde pour un projet (`managed`) n'y passe pas : seul
 * le propriétaire l'écrit, depuis les réglages du projet.
 *
 * L'empreinte couvre le `devcontainer.json`, les fichiers docker-compose qu'il nomme et
 * ceux qu'ils incluent ou étendent, le `.env` qu'ils interpolent, et tout le dossier
 * `.devcontainer/` (Dockerfile, scripts, features locales), liens suivis : le dossier que
 * les sessions confinées ne peuvent pas réécrire (S10). Un script appelé hors de ce dossier
 * par `initializeCommand` n'y est pas : la demande le montre en clair.
 */

/** Au-delà, le dossier `.devcontainer/` est refusé plutôt que lu en entier. */
const MAX_FILES = 2000

/** Au-delà, un fichier est refusé plutôt que lu : la lecture bloque le serveur le temps qu'elle dure. */
const MAX_FILE_BYTES = 16 * 1024 * 1024

/** Ce qui, dans un `devcontainer.json`, s'exécute sur l'hôte ou l'ouvre au conteneur. */
const HOST_KEYS = ['initializeCommand', 'runArgs', 'privileged', 'capAdd', 'securityOpt', 'mounts', 'workspaceMount'] as const

/** Les fichiers d'une configuration et leur empreinte commune. */
export interface DevcontainerFingerprint {
  hash: string
  /** Chemins relatifs au projet (ou absolus hors de lui), triés. */
  files: string[]
  /** Ce qui touche l'hôte, tel qu'écrit (JSON) : les clés du `devcontainer.json`, puis celles des services (`db.privileged`). */
  hostEntries: { key: string; value: string }[]
}

/** La confiance accordée à un projet : l'empreinte, qui l'a donnée, et quand. */
interface TrustRecord {
  hash: string
  userId: string
  at: string
}

export class DevcontainerTrust {
  constructor(private readonly root: string) {}

  /**
   * Refuse de démarrer le dev container d'un projet dont le `devcontainer.json` du dépôt
   * n'a pas reçu la confiance de son propriétaire, ou a changé depuis. Sans effet pour
   * celui que Solera garde, ou sans `devcontainer.json` du tout.
   */
  assertTrusted(project: { id: string; workspacePath: string }): void {
    const state = this.state(project)
    if (!state || state.trusted) return
    throw new ContainerRefusal(
      'devcontainer_untrusted',
      state.trustedHash
        ? `${state.files[0]} or a file it uses changed since the owner of this project trusted it. Starting the dev container runs what these files say, some of it on this machine: the owner must review them and trust them again, in the project settings.`
        : `Starting the dev container runs what ${state.files[0]} says, some of it on this machine. The owner of this project must review it and trust it first, in the project settings.`,
    )
  }

  /** Où en est la confiance d'un projet ; null sans `devcontainer.json` du dépôt. */
  state(project: { id: string; workspacePath: string }): DevcontainerTrustDto | null {
    const config = devcontainerConfigOf(project.workspacePath)
    if (!config) return null
    const fingerprint = devcontainerFingerprint(project.workspacePath, config)
    const record = this.read(project.id)
    return {
      hash: fingerprint.hash,
      files: fingerprint.files,
      hostEntries: fingerprint.hostEntries,
      trusted: record?.hash === fingerprint.hash,
      trustedHash: record?.hash ?? null,
      trustedBy: record?.userId ?? null,
      trustedAt: record?.at ?? null,
    }
  }

  /**
   * Fait confiance à la configuration telle qu'elle est, si son empreinte est encore
   * `hash` : celle que la personne a lue. Rend faux si elle a changé entre-temps.
   */
  async trust(project: { id: string; workspacePath: string }, hash: string, userId: string): Promise<boolean> {
    const config = devcontainerConfigOf(project.workspacePath)
    if (!config || devcontainerFingerprint(project.workspacePath, config).hash !== hash) return false
    const record: TrustRecord = { hash, userId, at: new Date().toISOString() }
    await mkdir(this.root, { recursive: true, mode: 0o700 })
    const path = this.pathOf(project.id)
    const temp = `${path}.${process.pid}.tmp`
    await writeFile(temp, JSON.stringify(record), { mode: 0o600 })
    await rename(temp, path)
    return true
  }

  private pathOf(projectId: string): string {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw new Error(`Invalid project id: ${projectId}`)
    return join(this.root, `${projectId}.json`)
  }

  private read(projectId: string): TrustRecord | null {
    try {
      const record = JSON.parse(readFileSync(this.pathOf(projectId), 'utf8')) as Partial<TrustRecord>
      return typeof record.hash === 'string' && typeof record.userId === 'string' && typeof record.at === 'string'
        ? (record as TrustRecord)
        : null
    } catch {
      return null
    }
  }
}

/**
 * L'empreinte d'une configuration : chaque fichier par son chemin et le SHA-256 de son
 * contenu, un fichier absent compris. Un `devcontainer.json` illisible a la sienne aussi :
 * le démarrage dira ensuite pourquoi il ne se lit pas.
 */
export function devcontainerFingerprint(workspace: string, configPath: string): DevcontainerFingerprint {
  const files = new Set<string>([configPath])
  let configuration: unknown = null
  try {
    configuration = JSON.parse(stripJsonc(readRegular(configPath)?.toString('utf8') ?? ''))
  } catch (err) {
    if (err instanceof ContainerRefusal) throw err
    // Illisible : seul son texte compte.
  }
  const compose = composeFilesOf(configuration, configPath)
  const composeEntries = composeClosure(compose, files)
  // Le `.env` du dossier du projet docker-compose, qu'il lit pour interpoler : absent, il compte aussi.
  if (compose[0]) files.add(join(dirname(compose[0]), '.env'))
  const folder = dirname(configPath)
  if (basename(folder) === '.devcontainer') for (const file of filesUnder(folder)) files.add(file)

  const shown = (file: string) => {
    const path = relative(workspace, file)
    return path.startsWith('..') || isAbsolute(path) ? file : path.split(sep).join('/')
  }
  // Le `devcontainer.json` d'abord, la demande le nomme ; le reste trié, pour une empreinte stable.
  const ordered = [configPath, ...[...files].filter((file) => file !== configPath).sort((a, b) => shown(a).localeCompare(shown(b)))]
  const hash = createHash('sha256')
  for (const file of ordered) hash.update(`${shown(file)}\0${contentHash(file)}\n`)
  return { hash: hash.digest('hex'), files: ordered.map(shown), hostEntries: [...hostEntriesOf(configuration), ...composeEntries] }
}

/**
 * Ce qui identifie un fichier dans l'empreinte : le SHA-256 de son contenu s'il est
 * régulier. Un lien qui ne mène pas à un fichier régulier compte par sa cible, un
 * périphérique, une FIFO ou une socket par son type : les lire bloquerait le serveur
 * (`/dev/zero` ne finit jamais).
 */
function contentHash(file: string): string {
  const content = readRegular(file)
  if (content) return createHash('sha256').update(content).digest('hex')
  const link = lstatSync(file, { throwIfNoEntry: false })
  if (!link) return 'missing'
  if (link.isSymbolicLink()) return `link:${readlinkSync(file)}`
  return link.isDirectory() ? 'directory' : 'special'
}

/**
 * Le contenu d'un fichier régulier, lien suivi ; null pour tout le reste. Au-delà de
 * `MAX_FILE_BYTES`, refusé : la lecture est synchrone, sur le chemin de chaque démarrage.
 */
function readRegular(file: string): Buffer | null {
  const stats = statSync(file, { throwIfNoEntry: false })
  if (!stats?.isFile()) return null
  if (stats.size > MAX_FILE_BYTES) {
    throw new ContainerRefusal('devcontainer_failed', `${file} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MiB: Solera does not read it to ask for trust.`)
  }
  return readFileSync(file)
}

/** Ce qui, dans un service docker-compose, ouvre l'hôte au conteneur. */
const COMPOSE_HOST_KEYS = ['privileged', 'cap_add', 'security_opt', 'network_mode', 'pid', 'ipc', 'devices', 'volumes'] as const

/**
 * Les fichiers docker-compose que docker-compose lira, de proche en proche : ceux que
 * nomme le `devcontainer.json`, puis ceux qu'ils incluent (`include`) ou dont un service
 * hérite (`extends.file`). Ajoutés à `files` ; rend ce qui, dans leurs services, ouvre l'hôte.
 */
function composeClosure(roots: string[], files: Set<string>): { key: string; value: string }[] {
  const entries: { key: string; value: string }[] = []
  const queue = [...roots]
  const seen = new Set<string>()
  while (queue.length > 0) {
    const file = queue.shift()!
    if (seen.has(file)) continue
    seen.add(file)
    files.add(file)
    let document: unknown
    const content = readRegular(file)
    if (!content) continue
    try {
      document = parseYaml(content.toString('utf8'))
    } catch {
      continue
    }
    if (typeof document !== 'object' || document === null) continue
    const { include, services } = document as { include?: unknown; services?: unknown }
    const near = (path: unknown) => (typeof path === 'string' ? [isAbsolute(path) ? path : resolve(dirname(file), path)] : [])
    for (const item of Array.isArray(include) ? include : include === undefined ? [] : [include]) {
      const path = typeof item === 'object' && item !== null ? (item as { path?: unknown }).path : item
      for (const entry of Array.isArray(path) ? path : [path]) queue.push(...near(entry))
    }
    if (typeof services !== 'object' || services === null) continue
    for (const [name, service] of Object.entries(services as Record<string, unknown>)) {
      if (typeof service !== 'object' || service === null) continue
      const config = service as Record<string, unknown>
      const extended = config.extends
      if (typeof extended === 'object' && extended !== null) queue.push(...near((extended as { file?: unknown }).file))
      for (const key of COMPOSE_HOST_KEYS) {
        if (config[key] !== undefined) entries.push({ key: `${name}.${key}`, value: JSON.stringify(config[key]) })
      }
    }
  }
  return entries
}

/**
 * Les fichiers d'un dossier, sous-dossiers compris. Un lien est suivi : vers un fichier,
 * il compte pour son contenu ; vers un dossier, celui-ci est parcouru sous le nom du lien,
 * une seule fois (un lien qui revient sur un dossier déjà vu ne boucle pas).
 */
function filesUnder(root: string): string[] {
  const found: string[] = []
  const visited = new Set<string>()
  const walk = (dir: string) => {
    const real = realpathSync(dir)
    if (visited.has(real)) return
    visited.add(real)
    // Triées : le nom sous lequel un dossier lié est vu ne dépend pas de l'ordre du système de fichiers.
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = join(dir, entry.name)
      const stats = entry.isSymbolicLink() ? statSync(path, { throwIfNoEntry: false }) : entry
      // Un lien cassé compte aussi : son apparition ou sa disparition change l'empreinte.
      if (stats?.isDirectory()) walk(path)
      else found.push(path)
      if (found.length > MAX_FILES) {
        throw new ContainerRefusal('devcontainer_failed', `${root} holds more than ${MAX_FILES} files: Solera does not read it to ask for trust.`)
      }
    }
  }
  walk(root)
  return found
}

function hostEntriesOf(configuration: unknown): { key: string; value: string }[] {
  if (typeof configuration !== 'object' || configuration === null) return []
  const config = configuration as Record<string, unknown>
  return HOST_KEYS.filter((key) => config[key] !== undefined).map((key) => ({ key, value: JSON.stringify(config[key]) }))
}

/** La confiance des projets, un fichier par projet, dans les données de Solera. */
export function devcontainerTrust(paths: { devcontainerTrust: string }): DevcontainerTrust {
  return new DevcontainerTrust(paths.devcontainerTrust)
}
