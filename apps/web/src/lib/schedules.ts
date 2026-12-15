import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  AgentConfig,
  AgentKind,
  ScheduleCadence,
  ScheduleOverlapPolicy,
  ScheduleCheckResultDto,
  ScheduleScope,
  ScheduleWorktreeMode,
  ScheduledRunDto,
  ScheduledTaskDto,
} from '@solera/protocol'
import { api } from './api'
import { useInstance } from './instance'
import { queryKeys } from './query-keys'

/**
 * Toutes les tâches planifiées visibles, tous projets confondus : la sidebar et la page
 * Planification lisent la même liste, filtrée par projet.
 *
 * Relue périodiquement : un tir part et finit sans qu'aucune requête de l'interface
 * l'ait provoqué, et l'état d'une tâche n'a pas de canal poussé à lui. Le premier statut
 * d'un fil neuf déclenche aussi une relecture, voir `useStatusFeed`.
 */
export function useSchedules() {
  return useQuery({
    queryKey: queryKeys.schedules,
    queryFn: () => api.get<ScheduledTaskDto[]>('/api/schedules'),
    staleTime: 10_000,
    refetchInterval: 20_000,
  })
}

export interface ScheduleInput {
  name: string
  agent: AgentKind
  config: AgentConfig
  prompt: string
  /** Null : la tâche ne part qu'à la demande, et `onDemand` doit être vrai. */
  cadence: ScheduleCadence | null
  /** Absent : vrai à la création, inchangé à la modification. */
  onDemand?: boolean
  /** Absent : à la racine du projet à la création, inchangé à la modification. */
  worktreeMode?: ScheduleWorktreeMode
  overlapPolicy: ScheduleOverlapPolicy
  /** Tirs confinés ou non (#146) ; null : le réglage du projet. */
  confined: boolean | null
  maxDurationMinutes: number
  /** Délai de refus d'une demande sans réponse ; absent : 15 min à la création, inchangé ensuite. */
  replyTimeoutMinutes?: number
  /** Null retire la vérification. */
  checkScript?: string | null
  checkTimeoutSeconds?: number
}

/**
 * Le fuseau où le serveur lit un motif cron : celui où l'aperçu d'une planification
 * calcule et affiche ses passages (`nextScheduleRun`, `formatDateTime` de `format.ts`).
 *
 * Celui du navigateur tant que l'instance n'est pas chargée, ou qu'un serveur plus
 * ancien que l'interface ne le donne pas : c'était l'aperçu d'avant.
 */
export function useServerTimeZone(): string {
  const { data } = useInstance()
  return data?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
}

function useInvalidate() {
  const queryClient = useQueryClient()
  return () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.schedules })
    // Un tir lancé ou une tâche supprimée changent aussi la liste des fils.
    void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all })
  }
}

export function useCreateSchedule(projectId: string) {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (input: ScheduleInput) =>
      api.post<ScheduledTaskDto>(`/api/projects/${projectId}/schedules`, input),
    onSuccess: invalidate,
  })
}

/**
 * Où créer une tâche depuis la page Planifiées : un projet, le vault (Savoir), l'instance
 * (réservée aux administrateurs) ou nulle part. Hors projet, ni worktree neuf ni
 * confinement.
 */
export type ScheduleTarget = { scope: 'project'; projectId: string } | { scope: Exclude<ScheduleScope, 'project'> }

/** Crée une tâche dans la portée choisie (`POST /api/schedules`). */
export function useCreateScopedSchedule() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ target, input }: { target: ScheduleTarget; input: ScheduleInput }) =>
      api.post<ScheduledTaskDto>('/api/schedules', { ...input, ...target }),
    onSuccess: invalidate,
  })
}

export function useUpdateSchedule() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & Partial<ScheduleInput & { enabled: boolean }>) =>
      api.patch<ScheduledTaskDto>(`/api/schedules/${id}`, patch),
    onSuccess: invalidate,
  })
}

export function useDeleteSchedule() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/api/schedules/${id}`),
    onSuccess: invalidate,
  })
}

export function useRunSchedule() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, skipCheck = false }: { id: string; skipCheck?: boolean }) =>
      api.post<ScheduledRunDto>(`/api/schedules/${id}/run`, { skipCheck }),
    onSuccess: invalidate,
  })
}

/** Révoque un accord durable de la tâche (#689) : la demande suivante est de nouveau posée. */
export function useRevokeTaskGrant() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ taskId, grantId }: { taskId: string; grantId: string }) =>
      api.delete<void>(`/api/schedules/${taskId}/grants/${grantId}`),
    onSuccess: invalidate,
  })
}

/** Joue un script de vérification sans rien lancer ; rien n'est mis en cache. */
export function useTestScheduleCheck(projectId: string) {
  return useMutation({
    mutationFn: (input: { script: string; timeoutSeconds: number; taskId?: string }) =>
      api.post<ScheduleCheckResultDto>(`/api/projects/${projectId}/schedules/check-test`, input),
  })
}

/** Comme `useTestScheduleCheck`, joué où la portée tourne : le vault, le dossier de données. */
export function useTestScopedScheduleCheck() {
  return useMutation({
    mutationFn: ({ target, ...input }: { target: ScheduleTarget; script: string; timeoutSeconds: number; taskId?: string }) =>
      api.post<ScheduleCheckResultDto>('/api/schedules/check-test', { ...input, ...target }),
  })
}

export function useApproveScheduleCheck() {
  const invalidate = useInvalidate()
  return useMutation({
    mutationFn: ({ id, script }: { id: string; script: string }) =>
      api.post<ScheduledTaskDto>(`/api/schedules/${id}/check/approve`, { script }),
    onSuccess: invalidate,
  })
}

