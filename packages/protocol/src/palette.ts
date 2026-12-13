import { z } from 'zod'
import { SEARCH_MIN_QUERY, type ContentFileDto } from './api.js'

/**
 * Palette de recherche : ce qu'elle ne trouve pas déjà dans les listes que l'interface
 * tient pour la navigation (projets, conversations, tâches, serveurs MCP) ni qu'elle
 * cherche déjà côté serveur (messages, cartes).
 */

/** Fichiers rendus par projet : de quoi déplier un groupe sans tout rapatrier. */
export const PALETTE_FILES_PER_PROJECT = 12

export const paletteFilesQuerySchema = z.object({
  q: z.string().trim().min(1).max(200),
  /**
   * Conversation d'où la palette est ouverte : son projet se cherche dans son répertoire,
   * worktree compris, puisque c'est là que le fichier choisi s'ouvrira.
   */
  conversationId: z.string().min(1).optional(),
})

export interface PaletteFileGroupDto {
  projectId: string
  /** Chemins relatifs au répertoire cherché, du plus probable au moins probable. */
  paths: string[]
}

export interface PaletteFilesDto {
  projects: PaletteFileGroupDto[]
}

/**
 * Le périmètre de la recherche dans le contenu des fichiers, du plus étroit au plus
 * large : le dossier de la session ouverte, la racine de son projet, tous les projets.
 */
export const PALETTE_CONTENT_SCOPES = ['session', 'project', 'all'] as const
export type PaletteContentScope = (typeof PALETTE_CONTENT_SCOPES)[number]

export const paletteContentQuerySchema = z.object({
  q: z.string().trim().min(SEARCH_MIN_QUERY).max(200),
  scope: z.enum(PALETTE_CONTENT_SCOPES),
  /**
   * La session d'où la palette est ouverte : le périmètre `session`, et, en `all`, son
   * projet cherché dans son dossier plutôt qu'à sa racine.
   */
  conversationId: z.string().min(1).optional(),
  /** Le projet sous les yeux : le périmètre `project`, et le premier servi en `all`. */
  projectId: z.string().min(1).optional(),
})

/**
 * Les fichiers trouvés dans un répertoire. `conversationId` dit qu'il s'agit du dossier
 * de cette session, où le fichier s'ouvrira ; sinon la racine de `projectId`.
 */
export interface PaletteContentGroupDto {
  projectId: string | null
  conversationId: string | null
  files: ContentFileDto[]
}

export interface PaletteContentDto {
  groups: PaletteContentGroupDto[]
  /** Vrai quand un plafond a arrêté la recherche avant d'avoir tout lu. */
  truncated: boolean
}

/** Un skill de la bibliothèque, sans l'inspection que demande sa page. */
export interface PaletteSkillDto {
  id: string
  /** Null pour un skill global. */
  projectId: string | null
  name: string
  description: string
  enabled: boolean
}

/**
 * Ce que la palette filtre elle-même, chargé une fois à l'ouverture : quelques centaines
 * de lignes au plus, qui répondent ensuite à la frappe sans aller-retour.
 */
export interface PaletteCatalogDto {
  skills: PaletteSkillDto[]
}
