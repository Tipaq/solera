import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Le registre des groupes de processus d'un hôte de runner, sur disque (#416) : un
 * fichier par groupe, à son numéro, qui porte l'heure de démarrage de son chef.
 *
 * Un hôte qui meurt sans s'arrêter (une exception, la mémoire) laisse ses processus
 * vivants : chacun est en tête de son groupe, et passe sous l'init du conteneur. Le
 * suivant part d'une table vide ; sans ce registre, un `pnpm dev` garderait son port et
 * l'action relancée échouerait. Au démarrage, l'hôte tue donc les groupes que le
 * précédent a laissés (`sweep`).
 *
 * Dans un conteneur partagé (le dev container d'un projet, où VS Code lance aussi les
 * siens), on ne tue que ce que l'hôte a lancé. Un chef encore vivant n'est tué que s'il
 * a démarré à l'heure notée : son numéro a pu être repris.
 */
export class ProcessLedger {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  /** Note le groupe d'un processus lancé. */
  record(pgid: number): void {
    try {
      writeFileSync(join(this.dir, String(pgid)), startTimeOf(pgid) ?? '', { mode: 0o600 })
    } catch {
      // Un registre qu'on n'écrit pas ne doit pas empêcher le lancement.
    }
  }

  /** Le groupe n'a plus de membre : rien à tuer au prochain démarrage. */
  forget(pgid: number): void {
    rmSync(join(this.dir, String(pgid)), { force: true })
  }

  /**
   * Tue les groupes qu'un hôte précédent a laissés, HUP et TERM puis KILL après
   * `killAfterMs`, et vide le registre. Rend les groupes visés.
   */
  async sweep(killAfterMs = 3_000): Promise<number[]> {
    const targets: number[] = []
    for (const name of safeList(this.dir)) {
      const pgid = Number(name)
      const noted = safeRead(join(this.dir, name))
      this.forget(pgid)
      if (!Number.isInteger(pgid) || pgid <= 1) continue
      const current = startTimeOf(pgid)
      // Chef vivant mais pas celui qu'on a lancé : son numéro a été repris.
      if (current !== null && noted && current !== noted) continue
      if (!signal(pgid, 0)) continue
      targets.push(pgid)
      signal(pgid, 'SIGHUP')
      signal(pgid, 'SIGTERM')
    }
    if (targets.length === 0) return targets
    const deadline = Date.now() + killAfterMs
    while (Date.now() < deadline && targets.some((pgid) => signal(pgid, 0))) await new Promise((resolve) => setTimeout(resolve, 100))
    for (const pgid of targets) signal(pgid, 'SIGKILL')
    return targets
  }
}

/** L'heure de démarrage d'un processus (22e champ de `/proc/<pid>/stat`), ou null hors de Linux ou s'il est parti. */
function startTimeOf(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    // Après le nom entre parenthèses, qui peut contenir des espaces.
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? null
  } catch {
    return null
  }
}

function signal(pgid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pgid, sig)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function safeRead(path: string): string {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}
