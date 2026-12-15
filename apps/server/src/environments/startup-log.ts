import type { EnvironmentStep } from '@solera/protocol'

/**
 * Le journal du démarrage d'un environnement : ses lignes, et, pour qui les suit, ses
 * étapes (#743). Une fonction d'abord, pour que ce qui n'écrit que des lignes reste
 * tel quel ; `step` marque l'entrée dans une étape, qui clôt la précédente. Rappelée
 * sur l'étape en cours, elle n'en change que le détail.
 */
export interface StartupLog {
  (line: string): void
  step?: (step: EnvironmentStep, detail?: string) => void
  /**
   * Une étape qui se poursuit à côté des autres, et au-delà du démarrage : les services
   * du pod du projet, que la session n'attend pas. Elle se clôt par sa poignée.
   */
  background?: (step: EnvironmentStep) => BackgroundStep
  /** Clôt l'étape en cours en avertissement : elle a échoué, le démarrage continue. */
  warn?: (message: string) => void
}

/** La fin d'une étape qui se poursuit en arrière-plan. */
export interface BackgroundStep {
  done(): void
  failed(message: string): void
}

/** Entre dans une étape, si le journal les suit. */
export function enterStep(log: StartupLog, step: EnvironmentStep, detail?: string): void {
  log.step?.(step, detail)
}

/** Clôt l'étape en cours en avertissement, si le journal les suit. */
export function warnStep(log: StartupLog, message: string): void {
  log.warn?.(message)
}

/** Une étape en arrière-plan, si le journal les suit ; sinon une poignée sans effet. */
export function backgroundStep(log: StartupLog, step: EnvironmentStep): BackgroundStep {
  return log.background?.(step) ?? { done: () => undefined, failed: () => undefined }
}

/** Un journal dont les lignes vont à `write`, et les étapes à `log`. */
export function wrapLog(log: StartupLog, write: (line: string) => void): StartupLog {
  const wrapped: StartupLog = (line) => write(line)
  if (log.step) wrapped.step = log.step
  if (log.background) wrapped.background = log.background
  if (log.warn) wrapped.warn = log.warn
  return wrapped
}

/** Un journal qui recopie chaque ligne par `write` avant de la passer à `log`, étapes comprises. */
export function teeLog(log: StartupLog, write: (line: string) => void): StartupLog {
  return wrapLog(log, (line) => {
    write(line)
    log(line)
  })
}

/** Un journal sans lecteur. */
export const silentLog: StartupLog = () => undefined
