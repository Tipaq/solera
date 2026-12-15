import { accessSync, constants, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { release } from 'node:os'
import { SandboxManager, type FilesystemPathEntry, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime'
import { shellQuote } from '../../platform/shells.js'
import type { Backend, Launch, PrivateDirs, SealedLaunch, Unavailable } from './backend.js'
import type { ConfinementPlan } from './plan.js'
import { isWithin, realPathOf } from './paths.js'
import { runProbe } from './probe.js'

/**
 * Le confinement natif, par srt (`@anthropic-ai/sandbox-runtime`, D10, #415) : bwrap sous
 * Linux et WSL, seatbelt sous macOS, que srt pilote. Solera ne fait que traduire la portée
 * d'une session en configuration de fichiers (`srtFilesystem`), une par lancement.
 *
 * **Le réseau reste ouvert** (profil `workspace`). srt le filtre toujours par sa CLI et
 * par `initialize()`, et refuse `*` dans ses domaines autorisés ; mais
 * `wrapWithSandbox` sans `initialize()` ni `network.allowedDomains` partage le réseau de
 * l'hôte et applique les règles de fichiers. Ce n'est pas documenté : la version de srt
 * est épinglée, et un essai réel en CI fige les deux (confinement.test.ts).
 */

/** Ce que tout bac à sable lit sous Linux : la chaîne d'outils du système. */
const LINUX_SYSTEM_DIRS = ['/usr', '/etc', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/opt']

/**
 * Cachés même quand le `PATH` les nomme : les lecteurs Windows et l'interopérabilité de
 * WSL, pour qu'aucun `.exe` ne tourne hors du confinement.
 */
const LINUX_DENIED_ROOTS = ['/mnt', '/run/WSL']

/** Ce que tout bac à sable lit sous macOS : la base système, Homebrew et `/opt`, les périphériques. */
const MACOS_SYSTEM_DIRS = [
  '/bin',
  '/sbin',
  '/usr',
  '/System',
  '/Library',
  '/opt',
  '/dev',
  '/private/etc',
  '/private/var/db',
  // `/bin/sh` y choisit le shell qu'il lance.
  '/private/var/select',
]

const XCODE_SELECT_LINK = '/var/db/xcode_select_link'

export interface SrtFilesystemInput {
  plan: ConfinementPlan
  dirs: PrivateDirs
  /** Les racines d'installation des exécutables de ce lancement. */
  extraReadable: readonly string[]
  /** Les dossiers système lisibles de la plateforme. */
  systemDirs: readonly string[]
  /** Toujours cachés, même nommés par le `PATH`. */
  deniedRoots: readonly string[]
}

/**
 * Le tmp que srt rend toujours inscriptible pour ses propres usages (son
 * `SANDBOX_OWN_WRITE_PATHS`), commun à tous les bacs à sable de la machine : une session
 * y écrirait ce qu'une autre lit. Caché et refusé ; le tmp de la session est `TMPDIR`.
 * Sous Linux, srt le remonte depuis l'hôte par-dessus tout refus de lecture :
 * `hideSharedTmp` le recouvre après lui.
 */
const SRT_SHARED_DIRS = ['/tmp/claude', '/private/tmp/claude']

/** Le tmp commun de srt sous Linux, recouvert d'un tmpfs vide en lecture seule. */
const LINUX_SHARED_TMP = '/tmp/claude'

/** Les mots d'une commande telle que srt la cite : séparés par une espace hors des guillemets. */
function shellWords(line: string): string[] {
  const words: string[] = []
  let word = ''
  let quote: string | null = null
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = null
    } else if (char === "'" || char === '"') {
      quote = char
    } else if (char === ' ') {
      if (word) words.push(word)
      word = ''
      continue
    }
    word += char
  }
  if (word) words.push(word)
  return words
}

/**
 * La commande bwrap de srt, `/tmp/claude` recouvert (#735). srt 0.0.83 le remonte de
 * l'hôte à la fin de ses montages, refus de lecture ou pas (un chemin à lui, codé en
 * dur) : une session y lirait ce que les commandes de Claude Code y laissent hors du
 * confinement. bwrap monte dans l'ordre : un tmpfs vide posé juste avant le `--` qui
 * clôt ses options (suivi de `<shell> -c`) passe par-dessus, que les montages de srt soient sur la ligne ou
 * dans son fichier d'arguments (`--args`). Sans `--`, la forme de la commande a changé :
 * refusé plutôt que lancé sans le recouvrement.
 */
export function hideSharedTmp(wrapped: string): string {
  const words = shellWords(wrapped)
  // srt clôt les options par `-- <shell> -c` : une valeur `--` n'y passe pas pour la fin.
  const end = words.findIndex((word, index) => word === '--' && words[index + 2] === '-c')
  if (end < 0) throw new Error(`srt: no end of bwrap options in ${wrapped}`)
  words.splice(end, 0, '--tmpfs', LINUX_SHARED_TMP, '--remount-ro', LINUX_SHARED_TMP)
  return words.join(' ')
}

/** Un chemin, jamais un motif : un `[` ou un `*` dans le nom d'un worktree reste un caractère. */
const literal = (path: string): FilesystemPathEntry => ({ path, literal: true })
const unique = (paths: readonly string[]) => [...new Set(paths)]

/**
 * La configuration de fichiers de srt pour un lancement : tout refuser en lecture, puis
 * réautoriser la portée.
 *
 * srt lit tout par défaut, `~` compris : identifiants des CLI, `~/.ssh`, données de
 * Solera, worktrees des autres sessions. On refuse donc `/` en entier (srt en garde
 * `/proc`, `/dev` et `/sys`), puis on rouvre les dossiers système, la chaîne d'outils,
 * ce que la portée donne à lire et ce qu'elle donne à écrire. Les autres dépôts, le home
 * de l'hôte et le tmp de l'hôte (les dossiers privés des autres sessions) restent
 * cachés. En écriture : les dossiers de travail et leur git en liste blanche, le home et
 * le tmp privés ; refusés par-dessus, ce qui redirige git et ce que l'hôte exécutera
 * plus tard (`plan.protected`). srt verrouille lui-même les dossiers qui mènent à un
 * refus, pour qu'on ne l'écarte pas en renommant un parent.
 */
export function srtFilesystem({ plan, dirs, extraReadable, systemDirs, deniedRoots }: SrtFilesystemInput): SandboxRuntimeConfig['filesystem'] {
  const allowWrite = unique([...plan.writable, dirs.home, dirs.tmp])
  const fromScope = [
    ...plan.toolchain.readableDirs,
    // Un dossier du `PATH` qui est un lien : srt monte sa cible à son nom.
    ...plan.toolchain.symlinks.map((link) => link.path),
    ...plan.readable,
    ...extraReadable,
    // Rouverts aussi en lecture : seatbelt ne déduit pas la lecture de l'écriture.
    ...allowWrite,
  ].filter((path) => !deniedRoots.some((root) => isWithin(path, root)))
  // Les dossiers système passent même sous une racine cachée : le `resolv.conf` de WSL vit dans `/mnt/wsl`.
  const allowRead = unique(withoutWritableInside([...systemDirs, ...fromScope], allowWrite))
  return {
    denyRead: [literal('/'), ...SRT_SHARED_DIRS.map(literal)],
    allowRead: allowRead.map(literal),
    allowWrite: allowWrite.map(literal),
    denyWrite: unique([...plan.protected, ...SRT_SHARED_DIRS]).map(literal),
  }
}

/**
 * Les dossiers à rouvrir en lecture, aucun ne contenant un dossier inscriptible.
 *
 * srt rouvre la lecture après l'écriture : le dossier commun git d'un worktree, rouvert
 * en lecture seule, recouvrirait ses `objects`, `refs` et `logs` inscriptibles, et plus
 * aucun commit ne passerait. Un tel dossier est donc remplacé par ses entrées, sauf
 * celles qui sont inscriptibles (déjà lisibles par leur écriture), et ainsi de suite
 * vers le bas. Lu à chaque lancement : une entrée créée ensuite par l'hôte (un
 * `packed-refs` qui n'existait pas) n'est vue qu'au lancement suivant.
 */
export function withoutWritableInside(readable: readonly string[], writable: readonly string[]): string[] {
  const holdsWritable = (dir: string) => writable.some((path) => path !== dir && isWithin(path, dir))
  return readable.flatMap((dir) => {
    if (!holdsWritable(dir)) return [dir]
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      return []
    }
    const entries = names.map((name) => join(dir, name)).filter((path) => !writable.some((root) => isWithin(path, root)))
    return withoutWritableInside(entries, writable)
  })
}

/** Les dossiers système de Linux, et `/etc/resolv.conf` quand il pointe ailleurs (WSL le lie dans `/mnt/wsl`). */
function linuxSystemDirs(): string[] {
  const resolvConf = realPathOf('/etc/resolv.conf')
  const outside = resolvConf && !LINUX_SYSTEM_DIRS.some((dir) => isWithin(resolvConf, dir))
  return [...LINUX_SYSTEM_DIRS.filter((dir) => existsSync(dir)), ...(outside ? [resolvConf] : [])]
}

function macosSystemDirs(): string[] {
  const developerDir = realPathOf(XCODE_SELECT_LINK)
  return [...MACOS_SYSTEM_DIRS, ...(developerDir ? [developerDir] : [])]
}

/**
 * Les réglages communs à tous les lancements, posés une fois pour le process : srt n'a
 * qu'une configuration globale. Jamais `network.allowedDomains` : sa présence ferait
 * passer chaque lancement par le proxy de srt (voir l'en-tête).
 *
 * - `allowAllUnixSockets` : pas de filtre seccomp sur les sockets Unix, comme sous
 *   l'ancien bwrap. Les outils de développement en ouvrent (l'IPC de `tsx`, un agent
 *   git) ; ceux de l'hôte restent hors de vue par les fichiers. Sans le filtre, srt
 *   passe `--disable-userns` à bwrap, que la sonde exige.
 * - `mandatoryDenySearchDepth: 1` : srt cherche ses refus obligatoires sous le dossier
 *   courant du serveur, pas sous celui du lancement ; ceux des dossiers de travail sont
 *   dans `plan.protected`. Le moins profond possible, pour ne rien parcourir pour rien.
 * - `allowPty` : macOS, un CLI ouvre `/dev/tty` comme sous l'ancien profil.
 */
const GLOBAL_CONFIG = {
  network: { allowAllUnixSockets: true },
  filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
  mandatoryDenySearchDepth: 1,
  allowPty: true,
} as const

let configured = false

function configureOnce(): void {
  if (configured) return
  configured = true
  // srt lance `bwrap` par son nom, que le shell chercherait dans le `PATH` filtré de la
  // session : par le chemin que la sonde a trouvé, celui du serveur.
  const bwrapPath = process.platform === 'linux' ? onServerPath('bwrap') : null
  // Le schéma exige `allowedDomains` ; `updateConfig` ne le vérifie pas, et c'est son
  // absence qui laisse le réseau ouvert.
  SandboxManager.updateConfig({ ...GLOBAL_CONFIG, ...(bwrapPath ? { bwrapPath } : {}) } as unknown as SandboxRuntimeConfig)
}

/** Un exécutable dans le `PATH` du serveur, par son chemin absolu. */
function onServerPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir.startsWith('/')) continue
    const path = join(dir, name)
    try {
      accessSync(path, constants.X_OK)
      return path
    } catch {
      // Le suivant.
    }
  }
  return null
}

/** La commande qui lance `launch` : `exec`, pour que rien ne reste entre le shell et le CLI. */
function commandLine(launch: Launch): string {
  return `exec ${[launch.command, ...launch.args].map(shellQuote).join(' ')}`
}

/**
 * Le relais d'un lancement `sealed`, devant sa commande : socat écoute sur la boucle
 * locale du bac à sable (le seul réseau qu'il ait) et mène au socket du proxy de la
 * session. On attend qu'il écoute, trois secondes au plus, pour que la première requête
 * du CLI ne tombe pas dans le vide. Il meurt avec le bac à sable.
 */
export function sealedRelayScript(sealed: SealedLaunch): string {
  const listening = ` 0100007F:${sealed.port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A`
  return [
    `${shellQuote(sealed.socat)} TCP4-LISTEN:${String(sealed.port)},bind=127.0.0.1,fork,reuseaddr,backlog=4096 UNIX-CONNECT:${shellQuote(sealed.socket)} >/dev/null 2>&1 &`,
    `_solera_i=0; while [ "$_solera_i" -lt 100 ] && ! grep -q ${shellQuote(listening)} /proc/net/tcp 2>/dev/null; do sleep 0.03; _solera_i=$((_solera_i + 1)); done; unset _solera_i`,
  ].join('\n')
}

/** Le socat du serveur, que le relais d'une session `sealed` lance ; null s'il manque. */
export function serverSocat(): string | null {
  return onServerPath('socat')
}

/** Le relais d'une session `sealed` peut-il démarrer ? Null : oui. */
export function probeSealedRelay(): Unavailable | null {
  return serverSocat() ? null : { code: 'confinement_socat_missing', fix: installCommand('socat') }
}

function srtBackend(name: Backend['name'], systemDirs: () => string[], deniedRoots: readonly string[]): Backend {
  return {
    name,
    coveredRoots: name === 'bwrap' ? LINUX_SYSTEM_DIRS : MACOS_SYSTEM_DIRS,
    deniedRoots,
    async wrap(plan, dirs, launch, extraReadable, sealed) {
      configureOnce()
      const readable = sealed ? [...extraReadable, sealed.dir, sealed.socat] : extraReadable
      const filesystem = srtFilesystem({ plan, dirs, extraReadable: readable, systemDirs: systemDirs(), deniedRoots })
      // `sealed` : une liste vide, sans proxy de srt (jamais `initialize()`), donne à bwrap
      // `--unshare-net` sans aucun pont. Le seul chemin vers dehors est notre relais.
      const line = sealed ? `${sealedRelayScript(sealed)}\n${commandLine(launch)}` : commandLine(launch)
      const custom = sealed
        ? ({ filesystem, network: { allowedDomains: [], deniedDomains: [] } } as unknown as Partial<SandboxRuntimeConfig>)
        : { filesystem }
      const command = await SandboxManager.wrapWithSandbox(line, 'sh', custom)
      // Absent, srt ne le monte pas, et le tmpfs de `/tmp` le cache déjà.
      const wrapped = name === 'bwrap' && existsSync(LINUX_SHARED_TMP) ? hideSharedTmp(command) : command
      return {
        command: '/bin/sh',
        args: ['-c', `exec ${wrapped}`],
        line: wrapped,
        // Sous Linux, bwrap tient l'arbre dans son espace de PID et meurt avec son parent.
        // Sous macOS, rien de tel : son propre groupe, que la fermeture tue en entier.
        detached: name === 'seatbelt',
      }
    },
    // Les emplacements que srt a pu poser pour un refus absent, retirés quand plus aucun
    // lancement ne les tient.
    done: () => SandboxManager.cleanupAfterCommand(),
  }
}

export const linuxBackend = srtBackend('bwrap', linuxSystemDirs, LINUX_DENIED_ROOTS)
export const macosBackend = srtBackend('seatbelt', macosSystemDirs, [])

// ---- Sondes ----

const INSTALL_COMMANDS: Array<{ ids: string[]; command: string }> = [
  { ids: ['debian', 'ubuntu'], command: 'sudo apt install bubblewrap' },
  { ids: ['fedora', 'rhel', 'centos', 'rocky', 'almalinux', 'amzn'], command: 'sudo dnf install bubblewrap' },
  { ids: ['arch', 'manjaro', 'endeavouros'], command: 'sudo pacman -S bubblewrap' },
  { ids: ['alpine'], command: 'sudo apk add bubblewrap' },
  { ids: ['opensuse', 'suse', 'sles', 'opensuse-leap', 'opensuse-tumbleweed'], command: 'sudo zypper install bubblewrap' },
]

/** Le profil AppArmor qui rend les espaces de noms à bwrap (Ubuntu 24.04 et suivantes). */
const APPARMOR_FIX =
  `printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile bwrap %s flags=(unconfined) {\\n  userns,\\n}\\n' "$(command -v bwrap)"` +
  ' | sudo tee /etc/apparmor.d/bwrap >/dev/null && sudo apparmor_parser -r /etc/apparmor.d/bwrap'

function distroIds(): string[] {
  let osRelease = ''
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      osRelease = readFileSync(file, 'utf8')
      break
    } catch {
      // Le suivant.
    }
  }
  const field = (name: string) =>
    (new RegExp(`^${name}=(.*)$`, 'mu').exec(osRelease)?.[1] ?? '').replaceAll(/["']/gu, '').trim()
  return [field('ID'), ...field('ID_LIKE').split(/\s+/u)].map((id) => id.toLowerCase()).filter(Boolean)
}

function installCommand(pkg = 'bubblewrap'): string {
  const ids = distroIds()
  const command = INSTALL_COMMANDS.find((entry) => entry.ids.some((id) => ids.includes(id)))?.command
  return command ? command.replace(/bubblewrap$/u, pkg) : pkg
}

/**
 * bwrap peut-il confiner sur cette machine, et sinon pourquoi et quelle commande lancer.
 * srt ne le sonde pas pour un utilisateur ordinaire : un refus d'AppArmor ne se verrait
 * qu'à chaque lancement. Un essai réel, avec les espaces de noms que srt demande, et
 * `--disable-userns` (bubblewrap 0.8) : sans lui, l'agent créerait un espace de noms
 * imbriqué où il serait root, et démonterait ce que srt a monté en lecture seule.
 */
export async function probeLinux(): Promise<Unavailable | null> {
  const result = await runProbe('bwrap', [
    '--ro-bind',
    '/',
    '/',
    '--unshare-pid',
    '--unshare-user',
    '--disable-userns',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    'true',
  ])
  if (result.error?.code === 'ENOENT') return { code: 'confinement_bwrap_missing', fix: installCommand() }
  if (result.status === 0) return null
  const stderr = result.stderr.trim()
  if (!stderr) return { code: 'confinement_failed', detail: result.error?.message || `exit ${String(result.status)}` }
  return bwrapProbeFailure(stderr, apparmorRestrictsUserns())
}

/** Ce que dit l'échec de l'essai de bwrap, d'après son message. */
export function bwrapProbeFailure(stderr: string, apparmorRestricted: boolean): Unavailable {
  // Avant 0.8, bwrap ne connaît pas `--disable-userns` : refusé plutôt que lancé sans.
  if (/unknown option.*--disable-userns/iu.test(stderr)) return { code: 'confinement_bwrap_too_old', fix: installCommand(), detail: stderr }
  // Le profil AppArmor ne sert que si c'est AppArmor qui refuse : un noyau où les
  // espaces de noms sont coupés autrement (`unprivileged_userns_clone`,
  // `max_user_namespaces`) tombe dans le cas général, avec ce que bwrap a dit.
  if (/namespace|uid map|permission denied/iu.test(stderr) && apparmorRestricted) {
    return { code: 'confinement_userns_blocked', fix: APPARMOR_FIX, detail: stderr }
  }
  return { code: 'confinement_failed', detail: stderr }
}

function apparmorRestrictsUserns(): boolean {
  try {
    return readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'
  } catch {
    return false
  }
}

/** Le `sandbox-exec` du système, que srt lance par ce chemin. */
const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

/** Darwin 23 est macOS 14, le plus ancien que le confinement accepte. */
const MIN_DARWIN_MAJOR = 23

export async function probeMacos(): Promise<Unavailable | null> {
  const major = Number(release().split('.')[0])
  if (Number.isFinite(major) && major < MIN_DARWIN_MAJOR) return { code: 'confinement_macos_too_old' }
  if (!existsSync(SANDBOX_EXEC)) return { code: 'confinement_failed', detail: `${SANDBOX_EXEC} is missing` }
  const result = await runProbe(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '--', '/usr/bin/true'])
  if (result.status === 0) return null
  const stderr = result.stderr.trim()
  // macOS refuse d'imbriquer deux bacs à sable : Solera lui-même tourne dans un autre.
  if (/Operation not permitted/iu.test(stderr)) return { code: 'confinement_seatbelt_nested', detail: stderr }
  return { code: 'confinement_failed', detail: stderr || result.error?.message || `exit ${String(result.status)}` }
}
