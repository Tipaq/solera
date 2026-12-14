import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Les réglages de l'app elle-même, gardés dans `preferences.json` à côté de ses données :
 * ceux du serveur vivent dans sa base, et la fenêtre n'a pas à les connaître.
 */
export interface DesktopPreferences {
  /** Fermer la fenêtre quitte l'app, au lieu de la laisser dans la barre système. */
  quitOnWindowClose: boolean
  /** L'avis « Solera reste dans la barre système » a été montré, une fois pour toutes. */
  trayNoticeShown: boolean
}

const DEFAULTS: DesktopPreferences = { quitOnWindowClose: false, trayNoticeShown: false }

export function readPreferences(file: string): DesktopPreferences {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return {
      quitOnWindowClose: typeof parsed.quitOnWindowClose === 'boolean' ? parsed.quitOnWindowClose : DEFAULTS.quitOnWindowClose,
      trayNoticeShown: typeof parsed.trayNoticeShown === 'boolean' ? parsed.trayNoticeShown : DEFAULTS.trayNoticeShown,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

export function writePreferences(file: string, change: Partial<DesktopPreferences>): DesktopPreferences {
  const next = { ...readPreferences(file), ...change }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
  return next
}
