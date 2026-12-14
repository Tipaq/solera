import { eq } from 'drizzle-orm'
import { appSettings, type Db } from '@solera/db'
import { agentKindSchema, cronScheduleSchema, type AgentKind, type AppSettingsDto } from '@solera/protocol'
import type { Config } from '../config.js'

export type AppSettings = AppSettingsDto

/**
 * Le masquage du jeton actif par défaut, CLI par CLI (D12, #423) : seulement une fois
 * essayé de bout en bout pour ce CLI, avec un vrai compte, par le proxy de Solera.
 * Une bascule posée par l'administrateur l'emporte.
 */
export const CREDENTIAL_MASKING_DEFAULTS: Record<AgentKind, boolean> = {
  claude: false,
  codex: false,
  opencode: false,
  grok: false,
}

/**
 * Les réglages d'instance, défauts du `config.toml` compris.
 *
 * La base l'emporte sur le fichier quand la clé y est posée : l'interface est le
 * moyen normal de régler, le fichier reste celui de provisionner une instance neuve.
 *
 * Relu à chaque appel plutôt que gardé en cache : ces réglages se lisent une fois par
 * jour dans une tâche planifiée et à l'ouverture d'un écran, jamais dans un chemin
 * chaud, et un cache aurait à s'invalider depuis l'écriture.
 *
 * Une valeur stockée qui ne passe plus la validation est ignorée au profit du défaut.
 * Le cas ne devrait pas arriver, les routes validant à l'écriture, mais une base
 * éditée à la main ne doit pas pouvoir empêcher le serveur de démarrer.
 */
export function readAppSettings(db: Db, config: Config): AppSettings {
  const days = readValue(db, 'autoArchiveDays')
  const schedule = readValue(db, 'autoArchiveSchedule')

  return {
    autoArchiveDays:
      typeof days === 'number' && Number.isInteger(days) && days >= 0
        ? days
        : config.retention.autoArchiveDays,
    autoArchiveSchedule:
      typeof schedule === 'string' && cronScheduleSchema.safeParse(schedule).success
        ? schedule
        : config.retention.autoArchiveSchedule,
    sttBaseUrl: readString(db, 'sttBaseUrl'),
    sttModel: readString(db, 'sttModel'),
    sttSecret: readString(db, 'sttSecret'),
    sttCleanupModel: readString(db, 'sttCleanupModel'),
    // Le fichier provisionne, la base l'emporte — comme le reste. Un vault posé dans
    // le `config.toml` d'une image sert une instance livrée avec son dossier de notes.
    vaultPath: readString(db, 'vaultPath') || config.vault.path,
    credentialMasking: readCredentialMasking(db),
  }
}

/** Les bascules du masquage : chaque CLI à sa valeur posée, sinon à son défaut. */
export function readCredentialMasking(db: Db): Record<AgentKind, boolean> {
  const stored = readValue(db, 'credentialMasking')
  const record = stored !== null && typeof stored === 'object' ? (stored as Record<string, unknown>) : {}
  return Object.fromEntries(
    agentKindSchema.options.map((agent) => {
      const value = record[agent]
      return [agent, typeof value === 'boolean' ? value : CREDENTIAL_MASKING_DEFAULTS[agent]]
    }),
  ) as Record<AgentKind, boolean>
}

/**
 * Le dossier du vault, ou null quand aucun n'est configuré. Seule la clé du vault est
 * lue : ceux qui n'ont besoin que d'elle (le lieu d'un tir) n'ont pas à porter tout le
 * reste de la configuration.
 */
export function vaultRoot(db: Db, config: Pick<Config, 'vault'>): string | null {
  const path = (readString(db, 'vaultPath') || config.vault.path).trim()
  return path.length > 0 ? path : null
}

export type AppSettingsPatch = Partial<Omit<AppSettings, 'credentialMasking'>> & {
  credentialMasking?: Partial<Record<AgentKind, boolean>>
}

export function writeAppSettings(db: Db, patch: AppSettingsPatch): void {
  // Une bascule absente du patch garde ce qui est stocké, et une jamais posée suit son
  // défaut : on fusionne avec le stocké, pas avec l'état lu.
  const stored = readValue(db, 'credentialMasking')
  const merged = patch.credentialMasking
    ? { ...patch, credentialMasking: { ...(stored !== null && typeof stored === 'object' ? stored : {}), ...patch.credentialMasking } }
    : patch
  for (const [key, value] of Object.entries(merged)) {
    if (value === undefined) continue

    const now = Date.now()
    const serialized = JSON.stringify(value)
    db.insert(appSettings)
      .values({ key, value: serialized, updatedAt: now })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: serialized, updatedAt: now } })
      .run()
  }
}

/** La chaîne vide comme défaut : ces réglages n'ont pas de valeur de provisionnement. */
function readString(db: Db, key: string): string {
  const value = readValue(db, key)
  return typeof value === 'string' ? value : ''
}

function readValue(db: Db, key: string): unknown {
  const row = db.select().from(appSettings).where(eq(appSettings.key, key)).get()
  if (!row) return undefined

  try {
    return JSON.parse(row.value)
  } catch {
    // Une valeur illisible vaut absente : le défaut reprend la main, et la prochaine
    // écriture depuis l'interface la remplacera.
    return undefined
  }
}
