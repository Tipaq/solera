import { randomUUID } from 'node:crypto'
import type { EnvironmentStep, SoleraEvent } from '@solera/protocol'
import type { BackgroundStep, StartupLog } from '../environments/startup-log.js'

export type EnvironmentStepEvent = Extract<SoleraEvent, { type: 'environment.step' }>
type Scope = EnvironmentStepEvent['scope']

/** Ce qu'on garde de la sortie d'une étape, pour la déplier dans le fil. */
const OUTPUT_LINES = 60
/** Une ligne en direct par seconde au plus : chacune s'écrit au journal. */
const LINE_INTERVAL_MS = 1_000
/** Un CLI plus vite apporté ne s'affiche pas : il était déjà en cache. */
const REVEAL_AFTER_MS = 1_500

interface Running {
  scope: Scope
  step: EnvironmentStep
  detail?: string
  startedAt: number
  output: string[]
}

/** La durée d'une étape terminée, pour les mesures de démarrage (#314). */
export interface StepTiming {
  scope: Scope
  step: EnvironmentStep
  detail?: string
  durationMs: number
  status: 'done' | 'warning' | 'failed'
}

/**
 * Les étapes du démarrage de l'environnement d'une session, dans son fil (#743) : un
 * événement `environment.step` quand une étape commence, une ligne de son journal par
 * seconde au plus pendant qu'elle dure, et sa durée et sa sortie quand elle finit.
 *
 * Un démarrage où rien ne démarre (pod déjà prêt, CLI en cache) ne s'affiche pas :
 * ses événements attendent qu'une étape d'environnement commence, ou que l'apport du
 * CLI dure, et un échec s'affiche toujours, avec l'étape où il a eu lieu.
 */
export class StartupSteps {
  readonly id = randomUUID()
  private current: Running | null = null
  private readonly pending: EnvironmentStepEvent[] = []
  private readonly timings: StepTiming[] = []
  /** Le temps déjà passé dans chaque étape close, par `scope:step` : y revenir la reprend. */
  private readonly spent = new Map<string, number>()
  /** Les étapes en arrière-plan encore ouvertes ; le compte rendu des durées les attend. */
  private background = 0
  private outcome: 'done' | 'failed' | null = null
  private visible = false
  private settled = false
  private lineShown = 0
  private timer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly append: (event: EnvironmentStepEvent) => void,
    private readonly onSettled: (timings: StepTiming[], status: 'done' | 'failed') => void = () => undefined,
    private readonly now: () => number = Date.now,
    private readonly revealAfterMs = REVEAL_AFTER_MS,
  ) {}

  /** Une étape a-t-elle commencé ? Sans elle, rien n'a démarré, et l'agent n'a pas d'étape à lui. */
  get started(): boolean {
    return this.current !== null || this.timings.length > 0
  }

  /** Le journal que le moteur reçoit pour un environnement : celui du projet, ou celui de la session. */
  log(scope: Scope): StartupLog {
    const log: StartupLog = (line) => this.line(line)
    log.step = (step, detail) => this.enter(scope, step, detail)
    log.background = (step) => this.startBackground(scope, step)
    log.warn = (message) => {
      if (!this.settled) this.close('warning', message)
    }
    return log
  }

  /**
   * Entre dans une étape et clôt la précédente ; sur l'étape en cours, n'en change que le
   * détail. Une étape déjà close reprend où elle en était : une seule ligne, à sa place,
   * et une durée qui s'ajoute.
   */
  enter(scope: Scope, step: EnvironmentStep, detail?: string): void {
    if (this.settled) return
    const current = this.current
    if (current && current.scope === scope && current.step === step) {
      if (detail !== undefined && detail !== current.detail) {
        current.detail = detail
        this.emit(this.running(current))
      }
      return
    }
    this.close('done')
    const spent = this.spent.get(`${scope}:${step}`) ?? 0
    this.current = { scope, step, ...(detail !== undefined ? { detail } : {}), startedAt: this.now() - spent, output: [] }
    // L'agent seul ne s'affiche jamais ; le CLI, s'il tarde (un téléchargement).
    if (step === 'cli') this.revealLater()
    else if (step !== 'agent') this.reveal()
    this.emit(this.running(this.current))
  }

  /** Clôt l'étape en cours : ce qui suit, jusqu'à la prochaine, n'est plus elle. */
  pause(): void {
    if (!this.settled) this.close('done')
  }

  /** Le démarrage a réussi : l'agent a démarré, ou l'environnement est prêt pour un fork. */
  ready(): void {
    if (this.settled) return
    this.close('done')
    this.finish('done')
  }

  /**
   * Le démarrage a échoué : l'étape en cours le dit, avec la raison. Les moteurs entrent
   * dans leur première étape avant tout refus ; entre deux étapes, ce qui peut échouer
   * prépare le lancement de l'agent (la place d'un runner, son contexte, son CLI) et
   * l'échec lui revient.
   */
  failed(message: string): void {
    if (this.settled) return
    if (!this.current && this.started) this.current = { scope: 'session', step: 'agent', startedAt: this.now(), output: [] }
    this.reveal()
    this.close('failed', message)
    this.finish('failed')
  }

  private line(line: string): void {
    const current = this.current
    if (this.settled || !current) return
    current.output.push(line)
    if (current.output.length > OUTPUT_LINES) current.output.shift()
    if (!this.visible || this.now() - this.lineShown < LINE_INTERVAL_MS) return
    this.lineShown = this.now()
    this.emit({ ...this.running(current), line: line.slice(0, 200) })
  }

  private finish(status: 'done' | 'failed'): void {
    this.settled = true
    this.clearTimer()
    this.pending.length = 0
    this.outcome = status
    this.report()
  }

  /** Les durées au journal du serveur, une fois le démarrage et ses étapes en arrière-plan finis. */
  private report(): void {
    if (this.outcome && this.background === 0 && this.visible) this.onSettled(this.timings, this.outcome)
  }

  /**
   * Une étape qui ne retient pas le démarrage, et peut finir après lui : les services du
   * pod du projet. Elle s'affiche à part de l'étape en cours, et ses événements passent
   * encore une fois le démarrage fini.
   */
  private startBackground(scope: Scope, step: EnvironmentStep): BackgroundStep {
    const startedAt = this.now()
    const base = { type: 'environment.step', startupId: this.id, scope, step } as const
    this.background += 1
    if (!this.settled) this.reveal()
    if (this.visible) this.append({ ...base, status: 'running', durationMs: 0 })
    let closed = false
    const close = (status: 'done' | 'failed', message?: string) => {
      if (closed) return
      closed = true
      this.background -= 1
      const durationMs = this.now() - startedAt
      this.timings.push({ scope, step, durationMs, status })
      if (this.visible) this.append({ ...base, status, durationMs, ...(message ? { message } : {}) })
      this.report()
    }
    return { done: () => close('done'), failed: (message) => close('failed', message) }
  }

  private close(status: StepTiming['status'], message?: string): void {
    const current = this.current
    if (!current) return
    this.current = null
    this.clearTimer()
    const durationMs = this.now() - current.startedAt
    const key = `${current.scope}:${current.step}`
    const timing: StepTiming = { scope: current.scope, step: current.step, ...(current.detail !== undefined ? { detail: current.detail } : {}), durationMs, status }
    const known = this.timings.findIndex((candidate) => `${candidate.scope}:${candidate.step}` === key)
    if (known === -1) this.timings.push(timing)
    else this.timings[known] = timing
    this.spent.set(key, durationMs)
    this.emit({
      ...this.base(current),
      status,
      durationMs,
      ...(current.output.length > 0 ? { output: current.output.join('\n') } : {}),
      ...(message ? { message } : {}),
    })
  }

  private base(running: Running): Omit<EnvironmentStepEvent, 'status'> {
    return {
      type: 'environment.step',
      startupId: this.id,
      scope: running.scope,
      step: running.step,
      ...(running.detail !== undefined ? { detail: running.detail } : {}),
    }
  }

  /** L'étape en cours, avec le temps qu'elle a déjà pris : le fil en déduit son début. */
  private running(current: Running): EnvironmentStepEvent {
    return { ...this.base(current), status: 'running', durationMs: this.now() - current.startedAt }
  }

  private emit(event: EnvironmentStepEvent): void {
    if (this.visible) this.append(event)
    else this.pending.push(event)
  }

  private revealLater(): void {
    if (this.visible) return
    this.timer = setTimeout(() => this.reveal(), this.revealAfterMs)
    this.timer.unref?.()
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private reveal(): void {
    if (this.visible || this.settled) return
    this.visible = true
    const current = this.current
    for (const event of this.pending.splice(0)) {
      // Écrit maintenant, l'événement de l'étape en cours dit le temps qu'elle a pris jusqu'ici.
      const late = current && event.status === 'running' && event.scope === current.scope && event.step === current.step
      this.append(late ? { ...event, durationMs: this.now() - current.startedAt } : event)
    }
  }
}
