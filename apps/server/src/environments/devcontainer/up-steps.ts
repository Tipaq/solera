import { enterStep, type StartupLog } from '../startup-log.js'

/** Ce qu'une ligne de `devcontainer up` dit de l'étape où il est. */
export type UpPhase =
  | { step: 'image'; detail: 'built' | 'pulled' }
  | { step: 'container'; detail: 'created' | 'reused' }
  | { step: 'services' }
  | { step: 'lifecycle'; detail: string }

/**
 * L'étape qu'une ligne du journal de `devcontainer up` annonce, ou null. Le CLI ne
 * publie pas ses étapes : on lit les commandes qu'il journalise (`Start: Run: docker …`)
 * et l'annonce de chaque commande de cycle de vie (`Running the postCreateCommand
 * from devcontainer.json...`).
 */
export function upPhaseOf(line: string): UpPhase | null {
  const lifecycle = /Running the (\w+Command) from devcontainer\.json/.exec(line)
  if (lifecycle) return { step: 'lifecycle', detail: lifecycle[1]! }
  if (/Unable to find image .* locally|: Pulling from /.test(line)) return { step: 'image', detail: 'pulled' }
  const run = /Start: Run: (?:\S*[/\\])?docker(?:\.exe)?(-compose)? (.*)$/.exec(line)
  if (!run) return null
  const args = run[2]!
  if (run[1] || /^compose\b/.test(args)) {
    if (/\bup\b/.test(args)) return { step: 'services' }
    return /\bbuild\b/.test(args) ? { step: 'image', detail: 'built' } : null
  }
  if (/^(?:buildx )?build\b/.test(args)) return { step: 'image', detail: 'built' }
  if (/^pull\b/.test(args)) return { step: 'image', detail: 'pulled' }
  if (/^run\b/.test(args)) return { step: 'container', detail: 'created' }
  if (/^start\b/.test(args)) return { step: 'container', detail: 'reused' }
  return null
}

/**
 * Les étapes d'un `devcontainer up`, lues de son journal : l'image, le conteneur ou
 * les services docker-compose, puis les commandes de cycle de vie. `finish`, une fois
 * `up` revenu, clôt une image restée sans détail (déjà là) et un conteneur que `up`
 * a repris tel quel. Des services docker-compose tirent leurs images eux-mêmes : l'image
 * reste alors sans détail plutôt que de se dire déjà là.
 *
 * `image: false` : l'image est déjà là, et `up` crée le conteneur (une session
 * confinée, sur l'image du conteneur du projet).
 */
export function upSteps(log: StartupLog, options: { image?: boolean } = {}): { log: StartupLog; finish(): void } {
  let image: 'built' | 'pulled' | null = null
  let started = options.image === false
  const lifecycle: string[] = []
  enterStep(log, started ? 'container' : 'image', started ? 'created' : undefined)
  const leaveImage = () => {
    if (!image) enterStep(log, 'image', 'present')
  }
  const watched: StartupLog = (line) => {
    const phase = upPhaseOf(line)
    if (phase?.step === 'image' && !started && image !== 'built') {
      image = phase.detail
      enterStep(log, 'image', phase.detail)
    } else if ((phase?.step === 'container' || phase?.step === 'services') && !started && lifecycle.length === 0) {
      if (phase.step === 'container') leaveImage()
      started = true
      enterStep(log, phase.step, phase.step === 'container' ? phase.detail : undefined)
    } else if (phase?.step === 'lifecycle') {
      if (!started) leaveImage()
      if (!lifecycle.includes(phase.detail)) lifecycle.push(phase.detail)
      enterStep(log, 'lifecycle', lifecycle.join(', '))
    }
    log(line)
  }
  if (log.step) watched.step = log.step
  return {
    log: watched,
    finish: () => {
      if (started || lifecycle.length > 0) return
      leaveImage()
      enterStep(log, 'container', 'reused')
    },
  }
}
