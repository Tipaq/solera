import { randomUUID } from 'node:crypto'
import type { RunnerHostBoot } from './launcher.js'
import type { RunnerHosts } from './registry.js'

/** Le préfixe des clés des hôtes dédiés des sessions confinées : `confined:<conversation>:<lancement>`. */
export const CONFINED_HOST_PREFIX = 'confined:'

/** Ce qui sait lancer l'hôte d'une session dans son bac à sable : son `ConfinedEnvironment`. */
export interface ConfinedHostSandbox {
  launchRunnerHost(key: string, boot: RunnerHostBoot, logDir: string): Promise<number | undefined>
}

/**
 * Les hôtes de runner dédiés des sessions confinées sur la machine (ADR 0006, #732) : un
 * par session, lancé détaché sous srt avec la configuration de fichiers de la session,
 * pour que son runner survive aux redémarrages du serveur comme ceux de l'hôte de la
 * machine.
 *
 * Une clé par runner, et non par conversation : un runner relancé pendant que le
 * précédent s'arrête (un arrêt n'est pas attendu) a son hôte et ses dossiers à lui, et
 * l'arrêt de l'ancien n'y touche pas. Un serveur redémarré reprend la clé que le registre
 * a gardée pour la conversation, et le bac à sable reconstruit retrouve le même hôte.
 */
export class ConfinedRunnerHosts {
  private readonly sandboxes = new Map<string, ConfinedHostSandbox>()
  private hosts: RunnerHosts | null = null

  constructor(private readonly logDir: string) {}

  static handles(key: string): boolean {
    return key.startsWith(CONFINED_HOST_PREFIX)
  }

  /** Posé une fois le registre des hôtes construit. */
  useRunnerHosts(hosts: RunnerHosts): void {
    this.hosts = hosts
  }

  /**
   * Le bac à sable de la session lancera son hôte, ou reprend celui de `key` après un
   * redémarrage ; rend la clé de l'hôte.
   */
  attach(conversationId: string, sandbox: ConfinedHostSandbox, key?: string): string {
    const held = key ?? `${CONFINED_HOST_PREFIX}${conversationId}:${randomUUID()}`
    this.sandboxes.set(held, sandbox)
    return held
  }

  /**
   * La fin du runner : son hôte est arrêté, s'il est encore celui de ce bac à sable. Un
   * bac à sable remplacé par une reprise de la même clé n'arrête pas l'hôte de son
   * successeur. Rend faux dans ce cas : ses dossiers privés sont aussi ceux du successeur.
   */
  async detach(key: string, sandbox: ConfinedHostSandbox): Promise<boolean> {
    if (this.sandboxes.get(key) !== sandbox) return false
    this.sandboxes.delete(key)
    await this.hosts?.dismiss(key)
    return true
  }

  /** Le pid de l'hôte lancé pour `key`, d'après le registre : Services y somme la session. */
  pid(key: string): number | null {
    return this.hosts?.pid(key) ?? null
  }

  launch(key: string, boot: RunnerHostBoot): Promise<number | undefined> {
    const sandbox = this.sandboxes.get(key)
    if (!sandbox) return Promise.reject(new Error(`No confined session holds the runner host ${key}.`))
    return sandbox.launchRunnerHost(key, boot, this.logDir)
  }
}
