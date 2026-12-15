import type { RunnerHostBoot } from './launcher.js'
import type { RunnerHosts } from './registry.js'

/** Le préfixe des clés des hôtes dédiés des sessions confinées : `confined:<conversation>`. */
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
 * La clé suit la conversation, pas le bac à sable : un serveur redémarré reconstruit le
 * bac à sable de la session à sa reprise, qui retrouve le même hôte. Seul le bac à sable
 * enregistré en dernier pour une clé la lance et l'arrête.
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

  /** Le bac à sable de la session lancera son hôte ; rend la clé de l'hôte. */
  attach(conversationId: string, sandbox: ConfinedHostSandbox): string {
    const key = `${CONFINED_HOST_PREFIX}${conversationId}`
    this.sandboxes.set(key, sandbox)
    return key
  }

  /**
   * La fin de la session : son hôte est arrêté, s'il est encore celui de ce bac à sable.
   * Un bac à sable remplacé (une reprise) n'arrête pas l'hôte de son successeur. Rend
   * faux dans ce cas : ses dossiers privés sont aussi ceux du successeur.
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
