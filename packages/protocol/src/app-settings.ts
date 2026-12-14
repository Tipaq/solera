import { Cron } from 'croner'
import { z } from 'zod'
import { agentKindSchema, type AgentKind } from './events.js'

/**
 * Motif cron à cinq champs, validé par la bibliothèque qui l'exécutera.
 *
 * Croner plutôt qu'une expression régulière : `31 2 * * *` et `0 0 30 2 *` se
 * ressemblent, mais le second ne tombe jamais. Seul ce qui sait calculer une
 * prochaine occurrence peut faire la différence.
 */
export const cronScheduleSchema = z.string().refine(
  (value) => {
    try {
      return new Cron(value, { paused: true }).nextRun() !== null
    } catch {
      return false
    }
  },
  { message: 'Invalid cron expression.' },
)

/**
 * Réglages qui valent pour l'instance entière.
 *
 * Lisibles par tout compte connecté, modifiables par le seul administrateur : rien ici
 * n'est sensible, et l'interface a besoin de la valeur pour dire à chacun au bout de
 * combien de temps ses fils seront rangés.
 */
export interface AppSettingsDto {
  autoArchiveDays: number
  autoArchiveSchedule: string
  /**
   * Dictée vocale, sur toute API au format OpenAI (`/audio/transcriptions`).
   *
   * `sttSecret` est le nom d'un secret du dépôt, jamais la clé elle-même : la valeur
   * ne circule pas hors du serveur. Les trois premiers champs vides coupent la dictée,
   * `sttCleanupModel` vide coupe seulement la passe de nettoyage.
   */
  sttBaseUrl: string
  sttModel: string
  sttSecret: string
  sttCleanupModel: string
  /**
   * La racine du vault du lieu *Savoir*. Vide signifie « pas de vault », ce qui est
   * l'état d'une instance qui ne prend pas de notes.
   *
   * Un réglage d'instance et non de compte : le vault n'est pas un répertoire de
   * travail, c'est une ressource partagée, comme un service. Les droits qui disent ce
   * qu'un agent peut y écrire se posent dossier par dossier, pas ici.
   */
  vaultPath: string
  /**
   * Masquage du jeton de compte dans les sessions confinées (D12, #423), une bascule par
   * CLI. Actif : le CLI ne voit qu'une sentinelle, et le proxy de Solera pose le vrai
   * jeton vers son seul hôte d'API ; un compte que le masquage ne sait pas couvrir (un
   * compte qui se rafraîchit) refuse la session, il ne repasse jamais au jeton en clair.
   */
  credentialMasking: Record<AgentKind, boolean>
}

/** Résultat d'un passage d'archivage lancé à la main. */
export interface ArchiveRunDto {
  archived: number
}

export const updateAppSettingsBodySchema = z.object({
  /**
   * Zéro coupe l'archivage automatique. La borne haute n'a rien de sacré, elle écarte
   * seulement les valeurs qui ne veulent rien dire pour un réglage exprimé en jours.
   */
  autoArchiveDays: z.number().int().min(0).max(3650).optional(),
  autoArchiveSchedule: cronScheduleSchema.optional(),
  // La chaîne vide est une valeur légitime partout : elle désactive.
  sttBaseUrl: z
    .string()
    .trim()
    .refine((value) => value === '' || /^https?:\/\//.test(value), {
      message: 'Base URL must start with http:// or https://.',
    })
    .optional(),
  sttModel: z.string().trim().max(200).optional(),
  sttSecret: z.string().trim().max(200).optional(),
  sttCleanupModel: z.string().trim().max(200).optional(),
  /**
   * Chemin absolu, ou vide pour couper le vault.
   *
   * Absolu parce qu'un chemin relatif se lirait depuis le répertoire courant du
   * daemon, qui n'est pas un endroit que l'utilisateur connaît — et il ne désignerait
   * pas le même dossier selon la façon dont le service a démarré.
   */
  vaultPath: z
    .string()
    .trim()
    .max(4096)
    .refine((value) => value === '' || value.startsWith('/'), {
      message: 'The vault path must be absolute.',
    })
    .optional(),
  // Partiel : une bascule absente garde sa valeur.
  credentialMasking: z
    .object(Object.fromEntries(agentKindSchema.options.map((agent) => [agent, z.boolean().optional()])) as Record<AgentKind, z.ZodOptional<z.ZodBoolean>>)
    .strict()
    .optional(),
})

/** Résultat d'une dictée transcrite. */
export interface TranscriptionDto {
  text: string
}
