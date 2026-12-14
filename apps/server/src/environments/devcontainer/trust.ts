import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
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
 * L'empreinte couvre le `devcontainer.json`, les fichiers docker-compose qu'il nomme, et
 * tout le dossier `.devcontainer/` (Dockerfile, scripts, features locales) : le dossier que
 * les sessions confinées ne peuvent pas réécrire (S10). Un script appelé hors de ce dossier
 * par `initializeCommand` n'y est pas : la demande le montre en clair.
 */

/** Au-delà, le dossier `.devcontainer/` est refusé plutôt que lu en entier. */
const MAX_FILES = 2000

/** Ce qui, dans un `devcontainer.json`, s'exécute sur l'hôte ou l'ouvre au conteneur. */
const HOST_KEYS = ['initializeCommand', 'runArgs', 'privileged', 'capAdd', 'securityOpt', 'mounts', 'workspaceMount'] as const

/** Les fichiers d'une configuration et leur empreinte commune. */
export interface DevcontainerFingerprint {
  hash: string
  /** Chemins relatifs au projet (ou absolus hors de lui), triés. */
  files: string[]
  /** Les clés de `HOST_KEYS` présentes, telles qu'écrites (JSON). */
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
    configuration = JSON.parse(stripJsonc(readFileSync(configPath, 'utf8')))
  } catch {
    // Illisible : seul son texte compte.
  }
  for (const file of composeFilesOf(configuration, configPath)) files.add(file)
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
  return { hash: hash.digest('hex'), files: ordered.map(shown), hostEntries: hostEntriesOf(configuration) }
}

function contentHash(file: string): string {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return 'missing'
  }
}

/** Les fichiers d'un dossier, sous-dossiers compris ; un lien est lu comme ce qu'il vise. */
function filesUnder(root: string): string[] {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const stats = entry.isSymbolicLink() ? statSync(path, { throwIfNoEntry: false }) : entry
      if (stats?.isDirectory() && !entry.isSymbolicLink()) walk(path)
      else if (stats?.isFile() || entry.isSymbolicLink()) found.push(path)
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
