import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  actionRunStatusOf,
  MAX_ACTION_LABEL_CHARS,
  MAX_TRY_TITLE_CHARS,
  resolveActionUrl,
  type ActionDto,
  type ActionRunDetailDto,
  type ActionSuggestion,
  type CreateProjectActionBody,
  type ProjectActionDto,
  type ProjectActionRunResult,
  type ScheduleCheckResultDto,
  type ScheduledRunDto,
  type ScheduledTaskDto,
  type ServiceActionControl,
  type TerminalDto,
  type UpdateProjectActionBody,
} from '@solera/protocol'
import { api } from './api'
import { relativeDate } from './dates'
import { useTranslate, type MessageKey, type MessageParams } from './i18n'
import { showTerminal } from './panel'
import { queryKeys } from './query-keys'
import type { ScheduleInput, ScheduleTarget } from './schedules'


/**
 * Toutes les actions visibles, tous projets confondus : commandes et tâches d'agent, que
 * `type` distingue. Le panneau filtre son projet, la palette les propose toutes.
 *
 * Relue périodiquement : un agent en propose une sans passer par une route que le
 * socket signalerait, l'état d'un service change sans qu'on y touche, et un tir planifié
 * part et finit sans qu'aucune requête de l'interface l'ait provoqué. Le premier statut
 * d'un fil neuf déclenche aussi une relecture, voir `useStatusFeed`.
 */
export function useActions() {
  return useQuery({
    queryKey: queryKeys.actions.all,
    queryFn: () => api.get<ActionDto[]>('/api/actions'),
    staleTime: 5_000,
    refetchInterval: 10_000,
  })
}

/** Un tir lancé ou une tâche supprimée changent aussi la liste des fils. */
/** Les commandes parmi les actions : ce que les terminaux et les lancements savent lire. */
export const commandsOf = (actions: readonly ActionDto[]): ProjectActionDto[] =>
  actions.filter((action): action is ProjectActionDto => action.type === 'command')

function useInvalidateWithConversations() {
  const queryClient = useQueryClient()
  return () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.actions.all })
    void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all })
  }
}

function useInvalidate() {
  const queryClient = useQueryClient()
  return (projectId?: string) => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.actions.all })
    if (projectId) void queryClient.invalidateQueries({ queryKey: queryKeys.terminals(projectId) })
  }
}

/** Le corps d'une tâche d'agent : le même que celui d'une commande, la nature en plus. */
export type AgentActionBody = ScheduleInput & { type: 'agent' }

/** Crée dans un projet une commande ou, avec `type: 'agent'`, une tâche d'agent. */
export function useCreateAction(projectId: string) {
  const invalidate = useInvalidateWithConversations()
  return useMutation({
    mutationFn: (input: CreateProjectActionBody | AgentActionBody) =>
      api.post<ActionDto>(`/api/projects/${projectId}/actions`, input),
    onSuccess: () => invalidate(),
  })
}

/** Crée une tâche d'agent dans la portée choisie (`POST /api/actions`). */
export function useCreateScopedAction() {
  const invalidate = useInvalidateWithConversations()
  return useMutation({
    mutationFn: ({ target, input }: { target: ScheduleTarget; input: ScheduleInput }) =>
      api.post<ScheduledTaskDto>('/api/actions', { ...input, ...target, type: 'agent' }),
    onSuccess: () => invalidate(),
  })
}

/**
 * La pause d'une commande planifiée n'envoie que `{ schedule: { enabled } }` ; celle d'une
 * tâche d'agent, `{ enabled }`.
 */
export function useUpdateAction() {
  const invalidate = useInvalidateWithConversations()
  return useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & (UpdateProjectActionBody | Partial<ScheduleInput & { enabled: boolean }>)) =>
      api.patch<ActionDto>(`/api/actions/${id}`, patch),
    onSuccess: () => invalidate(),
  })
}

/** Refuse une proposition : la commande revient à ce qui a été validé, ou disparaît. */
export function useRejectAction() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: string) => api.post<ProjectActionDto | undefined>(`/api/actions/${id}/reject`),
    onSuccess: () => invalidate(),
  })
}

export function useApproveAction() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: string) => api.post<ProjectActionDto>(`/api/actions/${id}/approve`),
    onSuccess: () => invalidate(),
  })
}

/**
 * Les derniers passages d'une action avec l'extrait de leur sortie, pour son détail : la
 * liste des actions ne les porte pas, relue trop souvent pour charger vingt extraits par
 * action. Relue avec elle, pour qu'un passage en cours se close sous les yeux.
 */
export function useActionRuns(actionId: string | null) {
  return useQuery({
    queryKey: queryKeys.actions.runs(actionId),
    queryFn: () => api.get<ActionRunDetailDto[]>(`/api/actions/${actionId}/runs`),
    enabled: actionId !== null,
    staleTime: 5_000,
    refetchInterval: 10_000,
  })
}

export function useDeleteAction() {
  const invalidate = useInvalidateWithConversations()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/api/actions/${id}`),
    onSuccess: () => invalidate(),
  })
}

/**
 * Lancer, piloter un service ou suivre son journal. Ce qui ouvre un terminal le met
 * devant : cliquer un bouton sans voir sa sortie donnerait l'impression qu'il n'a rien fait.
 * Sauf `reveal: false`, quand celui qui relance montre déjà la sortie (le détail d'une
 * commande lancée ici).
 *
 * Où : le worktree de `conversationId`, sinon `worktreeId` (« Lancer dans… » hors
 * conversation), sinon la racine, que le placement d'un service peut remplacer. `args`
 * s'ajoutent à la commande d'un lancement (« relancer seulement les échecs »).
 *
 * Un service qui tourne depuis un autre arbre échoue en 409 `service_running_elsewhere`,
 * ses `params` disant lequel (`cwd`, `branch`, `ports`, `href`) : `switch` le bascule.
 */
export function useRunAction() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({
      action,
      op = 'run',
      conversationId,
      worktreeId,
      args,
      switch: switching,
    }: {
      action: ProjectActionDto
      op?: 'run' | 'logs' | ServiceActionControl
      conversationId?: string
      worktreeId?: string
      args?: string[]
      switch?: boolean
      reveal?: boolean
    }) =>
      api.post<ProjectActionRunResult>(
        op === 'run' ? `/api/actions/${action.id}/run` : `/api/actions/${action.id}/service/${op}`,
        {
          ...(conversationId ? { conversationId } : worktreeId ? { worktreeId } : {}),
          ...(op === 'run' && args && args.length > 0 ? { args } : {}),
          ...(op === 'run' && switching ? { switch: true } : {}),
        },
      ),
    onSuccess: (result, { action, reveal = true }) => {
      invalidate(action.projectId)
      if (result.terminal && reveal) showTerminal(result.terminal.id)
    },
  })
}

/** Lance une tâche d'agent : `skipCheck` passe outre son script de vérification. */
export function useRunAgentAction() {
  const invalidate = useInvalidateWithConversations()
  return useMutation({
    mutationFn: ({ id, skipCheck = false }: { id: string; skipCheck?: boolean }) =>
      api.post<ScheduledRunDto>(`/api/actions/${id}/run`, { skipCheck }),
    onSuccess: () => invalidate(),
  })
}

/** Révoque un accord durable de la tâche (#689) : la demande suivante est de nouveau posée. */
export function useRevokeTaskGrant() {
  const invalidate = useInvalidateWithConversations()
  return useMutation({
    mutationFn: ({ taskId, grantId }: { taskId: string; grantId: string }) =>
      api.delete<void>(`/api/actions/${taskId}/grants/${grantId}`),
    onSuccess: () => invalidate(),
  })
}

/** Joue un script de vérification sans rien lancer ; rien n'est mis en cache. */
export function useTestActionCheck(projectId: string) {
  return useMutation({
    mutationFn: (input: { script: string; timeoutSeconds: number; taskId?: string }) =>
      api.post<ScheduleCheckResultDto>(`/api/projects/${projectId}/actions/check-test`, input),
  })
}

/** Comme `useTestActionCheck`, joué où la portée tourne : le vault, le dossier de données. */
export function useTestScopedActionCheck() {
  return useMutation({
    mutationFn: ({ target, ...input }: { target: ScheduleTarget; script: string; timeoutSeconds: number; taskId?: string }) =>
      api.post<ScheduleCheckResultDto>('/api/actions/check-test', { ...input, ...target }),
  })
}

/** Approuve le script de vérification d'une tâche d'agent. */
export function useApproveActionCheck() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, script }: { id: string; script: string }) =>
      api.post<ScheduledTaskDto>(`/api/actions/${id}/check/approve`, { script }),
    onSuccess: () => invalidate(),
  })
}

/**
 * « Trouvé dans le dépôt » : ce que la racine du projet sait lancer, moins ce qui est
 * déjà un bouton. Sous la clé des actions, pour être relue quand on en enregistre une.
 */
export function useActionSuggestions(projectId: string | null) {
  return useQuery({
    queryKey: queryKeys.actions.suggestions(projectId),
    queryFn: () => api.get<ActionSuggestion[]>(`/api/projects/${projectId}/actions/suggestions`),
    enabled: projectId !== null,
    staleTime: 30_000,
  })
}

/**
 * « Essayer » une commande de l'éditeur sans l'enregistrer. Rend le terminal d'essai,
 * dont la sortie se lit par sa socket ; il n'est pas mis devant, l'éditeur la montre.
 * Un essai remplace le précédent.
 */
export function useTryAction(projectId: string) {
  const t = useTranslate()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      command,
      subdir,
      label,
      conversationId,
    }: {
      command: string
      subdir?: string
      /** Le libellé saisi, pour titrer le terminal ; sinon la première ligne de la commande. */
      label?: string
      conversationId?: string
    }) => {
      const name = label?.trim() || command.trim().split('\n')[0]!.trim()
      return api.post<TerminalDto>(`/api/projects/${projectId}/actions/try`, {
        command,
        subdir: subdir || undefined,
        title: t('actions.try.title', { name }).slice(0, MAX_TRY_TITLE_CHARS),
        conversationId,
      })
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.terminals(projectId) }),
  })
}

const SUGGESTION_LABELS: Record<string, MessageKey> = {
  dev: 'actionSuggestion.label.dev',
  start: 'actionSuggestion.label.start',
  serve: 'actionSuggestion.label.serve',
  test: 'actionSuggestion.label.test',
  lint: 'actionSuggestion.label.lint',
  build: 'actionSuggestion.label.build',
  typecheck: 'actionSuggestion.label.typecheck',
  format: 'actionSuggestion.label.format',
  check: 'actionSuggestion.label.check',
  storybook: 'actionSuggestion.label.storybook',
  preview: 'actionSuggestion.label.preview',
  compose: 'actionSuggestion.label.compose',
}

/**
 * Ce qu'un clic sur une suggestion met dans l'éditeur. Le libellé traduit les noms
 * courants et garde les autres tels quels ; celui d'un espace de travail dit lequel.
 */
export function suggestionDraft(
  suggestion: ActionSuggestion,
  t: (key: MessageKey, params?: MessageParams) => string,
): CreateProjectActionBody & { subdir: string; url: string } {
  const known = SUGGESTION_LABELS[suggestion.name]
  const base = known ? t(known) : suggestion.name
  const label = suggestion.subdir
    ? t('actionSuggestion.inPackage', { label: base, package: suggestion.subdir.split('/').at(-1)! })
    : base
  return {
    label: label.slice(0, MAX_ACTION_LABEL_CHARS),
    kind: suggestion.kind,
    command: suggestion.command,
    subdir: suggestion.subdir,
    url: suggestion.url ?? '',
  }
}

/** L'infobulle d'une suggestion : d'où elle vient, et pourquoi cette nature. */
export function suggestionWhy(
  suggestion: ActionSuggestion,
  t: (key: MessageKey, params?: MessageParams) => string,
): string {
  const why = t(`actionSuggestion.why.${suggestion.reason}`, { name: suggestion.name })
  return t('actionSuggestion.from', { source: suggestion.source, why })
}

const RUNNING_STATES = ['active', 'activating', 'reloading']

/**
 * Ce qu'une action est en ce moment, lu de la même façon par le panneau et la palette :
 * sans ce calcul commun, l'un proposerait « Lancer » pendant que l'autre montre le
 * service en marche.
 */
export interface ActionView {
  /** Un service qui tourne, ou une tâche dont la commande n'est pas finie. */
  live: boolean
  failed: boolean
  /** Le geste principal, celui du disque et de la palette. */
  primary: 'review' | 'run' | 'stop' | 'output'
  /** Adresse à ouvrir, quand le service tourne et qu'elle est connue. */
  href: string | null
}

export function actionView(action: ProjectActionDto): ActionView {
  const { service, lastRun } = action
  const live = service ? RUNNING_STATES.includes(service.state) : (lastRun?.alive ?? false)
  // Une commande arrêtée (Ctrl-C, 130) n'a pas échoué.
  const failed = service
    ? service.state === 'failed'
    : lastRun !== null && !lastRun.alive && lastRun.exitCode !== null && actionRunStatusOf(lastRun.exitCode) === 'failed'
  const primary =
    action.status === 'proposed' ? 'review' : service && live ? 'stop' : live ? 'output' : 'run'
  return { live, failed, primary, href: service && live ? resolveActionUrl(action.url, service.ports) : null }
}

/** La phrase d'état d'une action, sous son libellé. */
export function describeActionState(action: ProjectActionDto, t: (key: MessageKey, params?: MessageParams) => string): string {
  const { service, lastRun } = action
  const view = actionView(action)
  // Les badges disent déjà « à relire », « en marche », « en échec » : la phrase
  // donne ce qu'ils ne peuvent pas dire, d'où vient l'action, où elle écoute, quoi faire.
  if (action.status === 'proposed') {
    return t('actions.state.proposedIn', { title: action.agentConversationTitle ?? t('actions.proposedInGone') })
  }
  if (service) {
    if (view.live) {
      return service.ports.length > 0
        ? t('actions.state.runningPorts', { ports: service.ports.map((port) => `:${port}`).join(' ') })
        : t('actions.state.running')
    }
    return view.failed ? t('actions.state.failed') : t('actions.state.stopped')
  }
  if (!lastRun) return t('actions.state.neverRun')
  if (lastRun.alive) return t('actions.state.taskRunning')
  const when = relativeDate(lastRun.startedAt)
  if (lastRun.exitCode === null || actionRunStatusOf(lastRun.exitCode) === 'stopped') {
    return t('actions.state.taskInterrupted', { when })
  }
  return lastRun.exitCode === 0
    ? t('actions.state.taskOk', { when })
    : t('actions.state.taskFailed', { code: lastRun.exitCode, when })
}
