/** `docker ps --format`, réduit à ce que le relevé de l'inactivité lit (#744). */
export const RUNNING_FORMAT = [
  '{{.ID}}',
  '{{.Label "devcontainer.local_folder"}}',
  '{{.Label "com.docker.compose.project"}}',
  '{{.Label "solera.ephemeral"}}',
].join('\t')

/** Le dev container d'un projet qui tourne, et ses services docker-compose. */
export interface RunningProjectContainer {
  projectId: string
  /** Le conteneur principal, en id court. */
  id: string
  /** Lui puis ses compagnons de docker-compose : ce qu'un arrêt arrête. */
  ids: string[]
}

/**
 * Les dev containers des projets parmi les conteneurs qui tournent (`docker ps
 * --format RUNNING_FORMAT`), reconnus à leur dossier comme le fait Services. Celui que
 * Solera a démarré d'abord (`startedId`), sinon le premier. Les conteneurs des sessions
 * confinées, et la copie de leurs services, n'en sont pas.
 */
export function runningProjectContainers(
  output: string,
  projects: readonly { id: string; workspacePath: string }[],
  startedId: (projectId: string) => string | null,
): RunningProjectContainer[] {
  const listed = output.split('\n').flatMap((line) => {
    const [id = '', localFolder = '', composeProject = '', ephemeral = ''] = line.split('\t')
    return id.trim() ? [{ id: id.trim(), localFolder, composeProject, ephemeral: ephemeral.trim() }] : []
  })
  return projects.flatMap((project) => {
    const own = listed.filter((container) => container.localFolder === project.workspacePath && !container.ephemeral)
    const started = startedId(project.id)
    const main = own.find((container) => started?.startsWith(container.id)) ?? own[0]
    if (!main) return []
    const companions = main.composeProject
      ? listed.filter((other) => other.composeProject === main.composeProject && other.id !== main.id)
      : []
    return [{ projectId: project.id, id: main.id, ids: [main.id, ...companions.map((container) => container.id)] }]
  })
}

/**
 * Un serveur de VS Code tourne-t-il parmi ces lignes de commande ? Dans le home
 * (`~/.vscode-server`) ou dans le volume de l'extension Dev Containers
 * (`/vscode/vscode-server`), sans point.
 */
export function vscodeIn(commandLines: string): boolean {
  return /vscode-server|\.vscode-remote|cursor-server/.test(commandLines)
}
