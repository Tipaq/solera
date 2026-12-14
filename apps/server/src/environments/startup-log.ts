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
}

/** Entre dans une étape, si le journal les suit. */
export function enterStep(log: StartupLog, step: EnvironmentStep, detail?: string): void {
  log.step?.(step, detail)
}

/** Un journal qui recopie chaque ligne par `write` avant de la passer à `log`, étapes comprises. */
export function teeLog(log: StartupLog, write: (line: string) => void): StartupLog {
  const tee: StartupLog = (line) => {
    write(line)
    log(line)
  }
  if (log.step) tee.step = log.step
  return tee
}

/** Un journal sans lecteur. */
export const silentLog: StartupLog = () => undefined
