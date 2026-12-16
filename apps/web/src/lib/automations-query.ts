import { useMemo } from 'react'
import {
  useActions,
  useApproveAction,
  useApproveActionCheck,
  useCreateAction,
  useCreateScopedAction,
  useDeleteAction,
  useRejectAction,
  useRunAction,
  useRunAgentAction,
  useUpdateAction,
} from './actions'
import { actionsStatus, type ActionsStatus } from './actions-tab'
import { automationsOf, type Automation, type AutomationDraft, type AutomationScope, type UnifiedRun } from './automations'
import { useAllConversations } from './conversations'
import { useProjects } from './projects'
import type { ScheduleTarget } from './schedules'
import { useAllSessionWorks, useSessionWorks } from './session-works-query'

export interface AutomationsData {
  items: Automation[]
  isPending: boolean
  /** Le coût d'un passage : celui de sa session ; null sans session (une commande). */
  costOf: (run: UnifiedRun) => number | null
}

/**
 * Les actions d'un projet, commandes et tâches d'agent, ou de toute l'instance, dans le
 * format commun (`lib/automations.ts`). Lit la liste que l'interface relit déjà.
 */
export function useAutomations(scope: AutomationScope): AutomationsData {
  const { data: actions, isPending } = useActions()
  const { data: conversations } = useAllConversations()
  const key = 'all' in scope ? null : scope.projectId

  return useMemo(() => {
    const costs = new Map((conversations ?? []).map((entry) => [entry.id, entry.costUsd]))
    return {
      items: automationsOf(actions ?? [], key === null ? { all: true } : { projectId: key }),
      isPending,
      costOf: (run) => (run.conversationId ? (costs.get(run.conversationId) ?? null) : null),
    }
  }, [actions, conversations, isPending, key])
}

/**
 * Ce qui tourne et ce qui attend dans un projet (ACT-1), pour le compte de son onglet
 * Actions et le point du bouton du panneau. Aucune requête de plus : les mêmes listes que
 * l'onglet, et les processus partagent celle de la page Services. `null` : tous les
 * projets visibles, pour l'onglet du portefeuille, qui lit en plus les travaux de fond
 * de chacun.
 */
export function useActionsStatus(projectId: string | null): ActionsStatus {
  const { items } = useAutomations(projectId ? { projectId } : { all: true })
  const works = useSessionWorks(projectId ?? undefined)
  const { data: projects } = useProjects()
  const visible = useMemo(
    () => (projectId ? [] : (projects ?? []).filter((project) => !project.archivedAt).map((project) => project.id)),
    [projectId, projects],
  )
  const everywhere = useAllSessionWorks(visible)
  return useMemo(() => {
    if (projectId) return actionsStatus(items, works)
    const shown = new Set(visible)
    return actionsStatus(
      items.filter((item) => item.projectId !== null && shown.has(item.projectId)),
      [...everywhere.values()].flat(),
    )
  }, [projectId, items, works, visible, everywhere])
}

/** Où lancer : le worktree d'une conversation, sinon la racine du projet. */
export interface LaunchPlace {
  conversationId?: string
}

/**
 * Les gestes sur une action, commande ou tâche d'agent : tous passent par `/api/actions`,
 * qui aiguille sur la nature de la ligne. `projectId` sert aux créations ; hors projet,
 * une tâche d'agent se crée dans la portée que `save` reçoit (PLF-10).
 *
 * La nature d'une action ne change pas à l'enregistrement (Q5) : une commande reste une
 * commande. L'éditeur fige le choix ; « Dupliquer » sert à en changer.
 */
export function useAutomationMutations(projectId: string | null) {
  const createAction = useCreateAction(projectId ?? '')
  const updateAction = useUpdateAction()
  const approveAction = useApproveAction()
  const rejectAction = useRejectAction()
  const deleteAction = useDeleteAction()
  const runAction = useRunAction()
  const createScoped = useCreateScopedAction()
  const runAgent = useRunAgentAction()
  const approveCheck = useApproveActionCheck()

  return {
    /**
     * Crée, ou enregistre `existing`. `target` : la portée choisie hors d'un
     * projet ; une tâche d'agent s'y crée, une commande reste dans son projet.
     */
    save: async (draft: AutomationDraft, existing?: Automation, target?: ScheduleTarget | null): Promise<void> => {
      // Une erreur de programmation, pas un message : l'éditeur fige la nature d'une action existante.
      if (existing && existing.what !== draft.what) throw new Error('An action keeps its nature: duplicate it instead.')
      if (existing) await updateAction.mutateAsync({ id: existing.id, ...draft.body })
      else if (draft.what === 'agent' && target) await createScoped.mutateAsync({ target, input: draft.body })
      else await createAction.mutateAsync(draft.what === 'agent' ? { type: 'agent', ...draft.body } : draft.body)
    },
    remove: (item: Automation) => deleteAction.mutateAsync(item.id),
    /** Lance une commande (ou démarre un service), ou un passage d'agent. */
    run: (item: Automation, place: LaunchPlace = {}) =>
      item.source.type === 'command'
        ? runAction.mutateAsync({ action: item.source, conversationId: place.conversationId })
        : runAgent.mutateAsync({ id: item.id }),
    /** Arrête un service ; rien pour le reste. */
    stop: async (item: Automation): Promise<void> => {
      if (item.source.type === 'command' && item.source.kind === 'service') {
        await runAction.mutateAsync({ action: item.source, op: 'stop' })
      }
    },
    setPaused: (item: Automation, paused: boolean) =>
      updateAction.mutateAsync({
        id: item.id,
        ...(item.source.type === 'command' ? { schedule: { enabled: !paused } } : { enabled: !paused }),
      }),
    /** Valide une commande proposée, ou le script de vérification d'une tâche. */
    approve: async (item: Automation) => {
      if (item.source.type === 'command') return approveAction.mutateAsync(item.id)
      const { check } = item.source
      return check ? approveCheck.mutateAsync({ id: item.id, script: check.script }) : undefined
    },
    /**
     * Refuse : une commande revient à ce qui a été validé (ou disparaît si rien ne l'a
     * été) ; une tâche perd son script de vérification et se met en pause (Q3).
     */
    reject: (item: Automation) =>
      item.source.type === 'command'
        ? rejectAction.mutateAsync(item.id)
        : updateAction.mutateAsync({ id: item.id, checkScript: null, enabled: false }),
  }
}
