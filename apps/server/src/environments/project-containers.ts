import type { ConfinedServices, ForwardedPortDto } from '@solera/protocol'
import type { ConfinementScope } from './confined/plan.js'
import type { ContainerNeed } from './devcontainer/containers.js'
import { ContainerRefusal } from './devcontainer/refusal.js'
import type { EnvironmentProvider } from './provider.js'

export interface ContainerProject {
  id: string
  workspacePath: string
  /** La mémoire du pod réglée dans le projet (#310), en octets ; null ou absente : le défaut du chart. Docker l'ignore. */
  memoryLimit?: number | null
  /** Les services docker-compose d'une session confinée (ADR 0001, #380) ; absent : partagés, le défaut d'un projet. */
  confinedServices?: ConfinedServices
}

/**
 * Le moteur des dev containers d'un serveur : Docker (`Devcontainers`, ADR 0001) ou un
 * pod par projet dans Kubernetes (`PodEnvironments`, ADR 0002). Un conteneur par
 * projet, partagé par ses sessions non confinées et ses terminaux, démarré à la
 * première qui en a besoin et jamais arrêté par Solera de lui-même.
 *
 * `Environments` ne parle qu'à cette interface : ce qu'un seul moteur sait faire y est
 * optionnel, plutôt que d'être cherché par `instanceof` ou par un `if (this.pods)`.
 * Seule exception, l'hôte confiné dans un pod (#312) : il remplace bwrap, pas un dev
 * container, et `Environments` le demande aux pods (`confinesHost`, `prepareHostConfined`,
 * `hostConfined`).
 */
export interface ProjectContainers {
  /** Le projet a-t-il un `devcontainer.json`, le sien ou celui que Solera garde pour lui ? */
  available(project: ContainerProject): boolean
  /**
   * Démarre le conteneur du projet s'il ne tourne pas, et y apporte le CLI de l'agent.
   * Lève un `ContainerRefusal`, avec sa raison, quand il ne peut pas servir.
   */
  prepare(project: ContainerProject, need: ContainerNeed, confined: boolean): Promise<void>
  /** Le fournisseur d'un projet dont le conteneur a été préparé. */
  provider(projectId: string): EnvironmentProvider
  /** Où en est le conteneur d'un projet, vu de Solera : en démarrage, l'échec du dernier. */
  status(projectId: string): { starting: boolean; failure: string | null }
  /** Le journal du dernier démarrage du projet, vide si Solera n'en a pas lancé. */
  startupLog(projectId: string): string[]
  /** Oublie le conteneur démarré : la prochaine session le redémarrera, ou le retrouvera. */
  forget(projectId: string): void
  /**
   * Le conteneur à elle d'une session ou d'un terminal confiné (#145, #312), à démarrer
   * par son `open`, sur l'image du conteneur du projet. `agent` : le CLI qu'il apporte à
   * son ouverture, quand le moteur ne le monte pas ; absent pour un terminal.
   */
  ephemeral(project: ContainerProject, scope: ConfinementScope, agent?: ContainerNeed['agent']): EnvironmentProvider
  /** Les ports du conteneur d'un projet et leur adresse sur l'hôte. Absent : aucun. */
  forwardedPorts?(projectId: string): ForwardedPortDto[]
}

/** Ce qu'on garde du journal d'un démarrage. */
const JOURNAL_LINES = 400

/**
 * Le cycle de démarrage commun aux deux moteurs, par projet : un seul démarrage à la
 * fois, que les suivants rejoignent ; son journal, gardé pour Services ; l'échec du
 * dernier, effacé au suivant qui réussit. `T` est ce que le moteur tient d'un conteneur
 * démarré.
 */
export class ProjectStartups<T> {
  private readonly running = new Map<string, T>()
  private readonly starting = new Map<string, Promise<T>>()
  private readonly journals = new Map<string, string[]>()
  private readonly failures = new Map<string, string>()

  get(projectId: string): T | undefined {
    return this.running.get(projectId)
  }

  set(projectId: string, started: T): void {
    this.running.set(projectId, started)
  }

  isStarting(projectId: string): boolean {
    return this.starting.has(projectId)
  }

  status(projectId: string): { starting: boolean; failure: string | null } {
    return { starting: this.starting.has(projectId), failure: this.failures.get(projectId) ?? null }
  }

  startupLog(projectId: string): string[] {
    return this.journals.get(projectId) ?? []
  }

  /** Arrêté ou relancé à la main : l'échec d'un démarrage d'avant ne le décrit plus. */
  forget(projectId: string): void {
    this.running.delete(projectId)
    this.failures.delete(projectId)
  }

  /** Le conteneur connu s'il vit encore, sinon le démarrage en cours, sinon un nouveau. */
  async ensure(projectId: string, alive: (known: T) => Promise<boolean>, start: () => Promise<T>): Promise<T> {
    const known = this.running.get(projectId)
    if (known && (await alive(known))) return known
    return this.join(projectId, start)
  }

  /**
   * Un démarrage qui remplace le conteneur (reconstruction, redémarrage) : refusé
   * pendant un autre, qui le recréerait aussitôt ou garderait pour prêt un conteneur
   * supprimé sous lui. Le refus est levé tout de suite, pas rendu en promesse : l'appelant
   * lance le démarrage sans l'attendre, et un rejet passerait pour un succès.
   */
  replace(projectId: string, busy: string, start: () => Promise<T>): Promise<T> {
    if (this.starting.has(projectId)) throw new ContainerRefusal('devcontainer_failed', busy)
    return this.join(projectId, start)
  }

  /** Attend la fin du démarrage en cours du projet, réussi ou non ; tout de suite sans démarrage. */
  async settled(projectId: string): Promise<void> {
    await this.starting.get(projectId)?.catch(() => undefined)
  }

  private join(projectId: string, start: () => Promise<T>): Promise<T> {
    let pending = this.starting.get(projectId)
    if (!pending) {
      pending = start().finally(() => this.starting.delete(projectId))
      this.starting.set(projectId, pending)
    }
    return pending
  }

  /**
   * Un démarrage journalisé : chaque ligne va au journal du projet et à `onLog`, et
   * l'échec, dit par `refusalOf`, au journal et dans `status`.
   */
  async journaled(
    projectId: string,
    onLog: (line: string) => void,
    run: (log: (line: string) => void) => Promise<T>,
    refusalOf: (err: unknown) => Error = (err) => err as Error,
  ): Promise<T> {
    this.running.delete(projectId)
    const journal: string[] = []
    this.journals.set(projectId, journal)
    const log = (line: string) => {
      journal.push(line)
      if (journal.length > JOURNAL_LINES) journal.shift()
      onLog(line)
    }
    try {
      const started = await run(log)
      this.failures.delete(projectId)
      this.running.set(projectId, started)
      return started
    } catch (err) {
      const refusal = refusalOf(err)
      this.failures.set(projectId, refusal.message)
      log(refusal.message)
      throw refusal
    }
  }
}
