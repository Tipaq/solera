import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ContainerRefusal } from '../devcontainer/refusal.js'

/**
 * Les commandes de cycle de vie d'un `devcontainer.json` dans le pod d'un projet (#742),
 * avec la sémantique de `@devcontainers/cli` : une chaîne passe par `/bin/sh -c`, un
 * tableau se lance tel quel, sans shell, et un objet lance chacune de ses commandes
 * nommées en parallèle. Une commande en échec arrête la suite.
 *
 * Le pod est partagé par tous les worktrees du projet : les commandes de création
 * (`onCreateCommand`, `updateContentCommand`, `postCreateCommand`) tournent dans chacun,
 * à la préparation d'une session, et ne se rejouent que si leurs entrées ont changé
 * (`creationFingerprint`). `postStartCommand` tourne une fois par démarrage du pod.
 */

/** Une commande de cycle de vie, telle que le `devcontainer.json` l'écrit. */
export type LifecycleCommand = string | string[] | Record<string, string | string[]>

export const CREATION_COMMANDS = ['onCreateCommand', 'updateContentCommand', 'postCreateCommand'] as const
export type LifecycleName = (typeof CREATION_COMMANDS)[number] | 'postStartCommand'

export interface LifecycleCommands {
  /** Les commandes de création présentes, dans l'ordre où elles tournent. */
  creation: { name: LifecycleName; command: LifecycleCommand }[]
  postStart: LifecycleCommand | null
}

/** Les commandes de cycle de vie d'un `devcontainer.json` ; une valeur illisible ou vide est ignorée. */
export function lifecycleCommandsOf(configuration: unknown): LifecycleCommands {
  const config = (configuration ?? {}) as Record<string, unknown>
  const creation = CREATION_COMMANDS.flatMap((name) => {
    const command = commandOf(config[name])
    return command ? [{ name, command }] : []
  })
  return { creation, postStart: commandOf(config.postStartCommand) }
}

function commandOf(value: unknown): LifecycleCommand | null {
  if (typeof value === 'string') return value.trim() ? value : null
  if (Array.isArray(value)) return value.length > 0 && value.every((part) => typeof part === 'string') ? (value as string[]) : null
  if (typeof value === 'object' && value !== null) {
    // Les commandes nommées d'un objet sont des chaînes ou des tableaux, pas des objets.
    const entries = Object.entries(value).flatMap(([label, part]) => {
      const command = commandOf(part)
      return typeof command === 'string' || Array.isArray(command) ? [[label, command] as const] : []
    })
    return entries.length > 0 ? Object.fromEntries(entries) : null
  }
  return null
}

/** Les lancements d'une commande : un seul, ou un par commande nommée d'un objet. */
export function launchesOf(command: LifecycleCommand): { label: string | null; argv: string[] }[] {
  const argv = (part: string | string[]) => (typeof part === 'string' ? ['/bin/sh', '-c', part] : part)
  if (typeof command === 'string' || Array.isArray(command)) return [{ label: null, argv: argv(command) }]
  return Object.entries(command).map(([label, part]) => ({ label, argv: argv(part) }))
}

/** Lance une commande du pod dans `cwd`, chaque ligne de sa sortie à `onLine`, et rend son code de sortie (null : tuée ou jamais lancée). */
export type LifecycleRunner = (argv: string[], cwd: string, onLine: (line: string) => void) => Promise<number | null>

/** Les dernières lignes d'une commande en échec, rendues dans le refus. */
const FAILURE_TAIL = 15

/**
 * Lance une commande de cycle de vie et attend toutes ses commandes nommées. Lève un
 * `ContainerRefusal` si l'une échoue, avec la fin de sa sortie.
 */
export async function runLifecycleCommand(
  name: LifecycleName,
  command: LifecycleCommand,
  cwd: string,
  run: LifecycleRunner,
  log: (line: string) => void,
): Promise<void> {
  const failures: string[] = []
  await Promise.all(
    launchesOf(command).map(async ({ label, argv }) => {
      const tail: string[] = []
      const code = await run(argv, cwd, (line) => {
        log(label ? `[${label}] ${line}` : line)
        tail.push(line)
        if (tail.length > FAILURE_TAIL) tail.shift()
      }).catch((err: Error) => {
        tail.push(err.message)
        return null
      })
      if (code === 0) return
      const what = label ? `"${label}"` : 'it'
      failures.push(`${what} ${code === null ? 'did not finish' : `exited with ${code}`}${tail.length > 0 ? `:\n${tail.join('\n')}` : ''}`)
    }),
  )
  if (failures.length > 0) {
    throw new ContainerRefusal('devcontainer_failed', `The ${name} of devcontainer.json failed in ${cwd}: ${failures.join('\n')}`)
  }
}

/**
 * Les fichiers de verrouillage lus à la racine d'un worktree : changés, ils rejouent les
 * commandes de création, qui y installent souvent les dépendances.
 */
export const LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
  'Pipfile.lock',
  'Gemfile.lock',
  'composer.lock',
]

/**
 * L'empreinte des entrées des commandes de création dans un worktree : le
 * `devcontainer.json` lu, l'image du pod (son digest quand le kubelet le donne), les
 * fichiers de verrouillage du worktree, et le dossier lui-même : un worktree supprimé
 * puis recréé au même chemin (sa branche le donne) n'a plus ses dépendances. L'inode
 * se réutilise aussitôt ; sa date de naissance, à la nanoseconde, l'en distingue.
 */
export function creationFingerprint(configuration: unknown, image: string, cwd: string): string {
  const hash = createHash('sha256').update(JSON.stringify(configuration ?? null)).update('\0').update(image)
  try {
    const dir = statSync(cwd, { bigint: true })
    hash.update(`\0${dir.ino}:${dir.birthtimeNs}`)
  } catch {
    hash.update('\0-')
  }
  for (const name of LOCKFILES) {
    let content: Buffer | null = null
    try {
      content = readFileSync(join(cwd, name))
    } catch {
      // Absent : il compte comme tel.
    }
    hash.update(`\0${name}\0`).update(content ? createHash('sha256').update(content).digest('hex') : '-')
  }
  return hash.digest('hex')
}

/**
 * Les empreintes des commandes de création déjà passées, une par worktree, dans un
 * dossier de Solera que le pod ne monte pas : un agent ne les fausse pas. Effacées avec
 * le cache du projet, elles rejouent tout.
 */
export class CreationStamps {
  constructor(private readonly dir: string) {}

  done(cwd: string, fingerprint: string): boolean {
    try {
      return readFileSync(this.fileOf(cwd), 'utf8') === fingerprint
    } catch {
      return false
    }
  }

  record(cwd: string, fingerprint: string): void {
    mkdirSync(this.dir, { recursive: true })
    writeFileSync(this.fileOf(cwd), fingerprint)
  }

  private fileOf(cwd: string): string {
    return join(this.dir, createHash('sha256').update(cwd).digest('hex').slice(0, 32))
  }
}

/**
 * Les variables qui mènent les caches de téléchargement des gestionnaires de paquets
 * dans le dossier de cache du projet, monté dans son pod : ils survivent au pod.
 * `XDG_CACHE_HOME` n'en est pas : il cacherait ce que l'image a posé dans `~/.cache`
 * (le pnpm de corepack, par exemple). Le store de pnpm n'en est pas non plus : sans
 * réglage, pnpm le pose à la racine du montage du projet, déjà persistant, où il peut
 * lier ses fichiers plutôt que les copier.
 */
export function packageCacheEnv(dir: string): Record<string, string> {
  return {
    npm_config_cache: join(dir, 'npm'),
    YARN_CACHE_FOLDER: join(dir, 'yarn'),
    BUN_INSTALL_CACHE_DIR: join(dir, 'bun'),
    PIP_CACHE_DIR: join(dir, 'pip'),
    UV_CACHE_DIR: join(dir, 'uv'),
    GOMODCACHE: join(dir, 'go', 'mod'),
    GOCACHE: join(dir, 'go', 'build'),
  }
}
