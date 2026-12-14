import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { max } from 'drizzle-orm'
import { projects, type ProjectRow } from '@solera/db'
import { DEVCONTAINER_ENVIRONMENT, MACHINE_ENVIRONMENT, type CreateProjectBody, type ProjectInstructionsMode } from '@solera/protocol'
import { environmentColumns } from '../environments/environments.js'
import { runsInPods } from '../environments/kubernetes/spec.js'
import { badRequest, conflict } from '../http/errors.js'
import type { AppContext } from '../http/context.js'
import { repoInstructionFiles } from '../instructions/store.js'
import { readUserSettings } from '../settings/user-settings.js'

/**
 * Déclarer un projet : une ligne qui pointe sur un dossier existant.
 *
 * Hors des routes parce que le daemon en a besoin aussi, `create_project` déposant la
 * même ligne qu'un clic dans l'interface — motif de `conversations/create.ts`. Seul
 * `createProject`, appelé par les routes HTTP (l'interface et l'API publique), crée un
 * dossier, pour un projet parti de zéro ; `create_project` passe par `insertProject` et
 * n'en crée jamais.
 */

export async function assertUsableWorkspace(path: string): Promise<string> {
  if (!isAbsolute(path)) {
    throw badRequest('workspace_not_absolute', 'The workspace path must be absolute.')
  }

  const resolved = resolve(path)
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw badRequest('workspace_missing', 'Directory {path} does not exist.', { path: resolved })
  }

  if (!info.isDirectory()) {
    throw badRequest('workspace_not_a_directory', '{path} is not a directory.', { path: resolved })
  }

  return resolved
}

/**
 * Le dossier que le clone va remplir.
 *
 * Symétrique de `assertUsableWorkspace` : là où un projet ordinaire exige un dossier qui
 * existe, un clone exige un emplacement libre. Un dossier existant mais vide est accepté,
 * parce que c'est ce que produit un `mkdir` fait d'avance par l'utilisateur.
 */
export async function assertFreeDestination(parentDir: string, directory: string): Promise<string> {
  if (!isAbsolute(parentDir)) {
    throw badRequest('workspace_not_absolute', 'The workspace path must be absolute.')
  }
  // Le nom de dossier vient d'une URL de dépôt : sans cette garde, `..` ferait écrire
  // le clone n'importe où sur le disque.
  if (directory.includes('/') || directory.includes('\\') || directory.startsWith('.')) {
    throw badRequest('clone_directory_invalid', 'The directory name must be a plain folder name.')
  }

  const parent = resolve(parentDir)
  const info = await stat(parent).catch(() => null)
  if (!info) {
    throw badRequest('workspace_missing', 'Directory {path} does not exist.', { path: parent })
  }
  if (!info.isDirectory()) {
    throw badRequest('workspace_not_a_directory', '{path} is not a directory.', { path: parent })
  }

  const destination = join(parent, directory)
  const existing = await readdir(destination).catch(() => null)
  if (existing && existing.length > 0) {
    throw conflict(
      'clone_destination_not_empty',
      'Directory {path} already exists and is not empty.',
      { path: destination },
    )
  }

  return destination
}

export interface ProjectFields {
  name: string
  workspacePath: string
  visibility: 'private' | 'shared'
  color: string | null
  /** Absent : le défaut du compte. `auto` : d'après ce que le dossier porte. */
  instructionsMode: ProjectInstructionsMode | undefined
}

/**
 * En fin de liste : s'insérer au milieu déplacerait visuellement des projets que
 * l'utilisateur avait rangés lui-même.
 */
export async function insertProject(
  ctx: AppContext,
  ownerId: string,
  fields: ProjectFields,
): Promise<ProjectRow> {
  const [highest] = await ctx.db.select({ max: max(projects.position) }).from(projects)
  // Ce que le compte a choisi pour ses projets à venir, quand la création ne dit rien.
  const asked = fields.instructionsMode ?? readUserSettings(ctx.db, ownerId).projectDefaults.instructionsMode

  const row: ProjectRow = {
    id: randomUUID(),
    ...fields,
    // Fixé dès la création : un mode résolu à chaque lancement basculerait le jour où
    // un agent crée un AGENTS.md. Faute de choix, le défaut du compte ; `auto` regarde
    // ce que le dossier porte déjà.
    instructionsMode:
      asked !== 'auto' ? asked : repoInstructionFiles(fields.workspacePath).length > 0 ? 'repo' : 'solera',
    ownerId,
    defaultConfig: null,
    designSystemPath: null,
    cap: null,
    turnCheckpoints: true,
    autonomousConfined: false,
    agentSecrets: [],
    sealedDomains: [],
    sealedPrepareCommand: null,
    podMemoryLimit: null,
    // L'hôte non confiné, comme avant la notion : changer d'environnement est un choix.
    // Dans un cluster, le pod du projet : rien n'y tourne dans celui de Solera (#408).
    ...environmentColumns(runsInPods() ? DEVCONTAINER_ENVIRONMENT : MACHINE_ENVIRONMENT),
    position: (highest?.max ?? 0) + 1,
    archivedAt: null,
    createdAt: Date.now(),
  }
  await ctx.db.insert(projects).values(row)
  return row
}

/** Le corps de création des routes HTTP : un dossier existant, ou un dossier à créer. */
export async function createProject(
  ctx: AppContext,
  ownerId: string,
  body: CreateProjectBody,
): Promise<ProjectRow> {
  let workspacePath: string
  if ('workspacePath' in body) {
    workspacePath = await assertUsableWorkspace(body.workspacePath)
  } else {
    // Un dossier déjà là mais vide passe aussi, comme pour un clone.
    workspacePath = await assertFreeDestination(body.parentDir, body.directory)
    await mkdir(workspacePath, { recursive: true })
  }
  return insertProject(ctx, ownerId, {
    name: body.name,
    workspacePath,
    visibility: body.visibility,
    color: body.color,
    instructionsMode: body.instructionsMode,
  })
}
