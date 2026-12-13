import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  BranchCleanupResultDto,
  CompareDto,
  GitHeadDto,
  PortfolioWorktreeStatusDto,
  WorktreeCleanupPlanDto,
  WorktreeCleanupResultDto,
  WorktreeDto,
  WorktreeState,
  WorktreeStatusListDto,
} from '@solera/protocol'
import { api } from './api'
import { projectScope } from './workspace-scope'
import { queryKeys } from './query-keys'



/**
 * L'avancement des chantiers d'un projet : chaque arbre jugé contre la branche par
 * défaut, avec les sessions qui y tiennent.
 *
 * Une seule requête par projet, partagée entre toutes les lignes de la barre latérale
 * qui la lisent : aucune commande git ne part d'un rendu. Le serveur peut répondre
 * d'une liste périmée pendant qu'il recalcule (`fresh: false`) : on repasse alors
 * peu après, une fois, pour avoir la suivante. Les tailles sur disque arrivent de la
 * même façon, plus lentement : tant qu'il en manque (`sizesPending`), on repasse.
 */
export function useWorktreeStatuses(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.worktreeStatus.ofProject(projectId ?? ''),
    queryFn: () => api.get<WorktreeStatusListDto>(`/api/projects/${projectId}/worktrees/status`),
    enabled: Boolean(projectId),
    staleTime: 15_000,
    // Périmée, ou complète sauf les faits de ses branches : la lecture suivante les aura.
    refetchInterval: (query) =>
      query.state.data ? (query.state.data.branchesPending ? 2_000 : relistDelay([query.state.data])) : false,
  })
}

/**
 * La même liste pour tous les projets visibles et non archivés, par projet : l'Activité
 * du portefeuille (#117) la lit d'une requête plutôt que d'une par projet. On repasse
 * tant qu'un des projets a répondu d'une liste périmée, ou sans toutes ses tailles.
 */
export function usePortfolioWorktreeStatuses() {
  return useQuery({
    queryKey: queryKeys.worktreeStatus.all,
    queryFn: () => api.get<PortfolioWorktreeStatusDto>('/api/worktrees/status'),
    staleTime: 15_000,
    refetchInterval: (query) => (query.state.data ? relistDelay(Object.values(query.state.data.projects)) : false),
  })
}

/**
 * Quand relire une liste : vite si elle est périmée, plus lentement si seules des tailles
 * manquent (un `du` sur un `node_modules` prend des secondes), jamais sinon.
 */
function relistDelay(lists: WorktreeStatusListDto[]): number | false {
  if (lists.some((list) => !list.fresh)) return 2_000
  if (lists.some((list) => list.sizesPending)) return 5_000
  return false
}

export function useWorktrees(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.worktrees(projectId ?? ''),
    queryFn: () => api.get<WorktreeDto[]>(`/api/projects/${projectId}/worktrees`),
    enabled: Boolean(projectId),
    staleTime: 15_000,
  })
}

export function useCreateWorktree(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { name: string; baseRef: string; cardId?: string }) =>
      api.post<WorktreeDto>(`/api/projects/${projectId}/worktrees`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktrees(projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktreeStatus.ofProject(projectId) })
    },
  })
}

/**
 * La branche extraite là où le fil travaille, pour la pastille de son en-tête.
 *
 * Une lecture à part, d'une ou deux commandes git, plutôt que la liste des projets —
 * qui en coûte quatre par projet — ou celle des worktrees. Relue à la fin d'un tour
 * par l'appelant, et au retour sur la fenêtre, pour un `git switch` fait ailleurs.
 */
export function useGitHead(conversationId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.gitHead(conversationId),
    queryFn: () => api.get<GitHeadDto | null>(`/api/conversations/${conversationId}/git/head`),
    enabled: enabled && Boolean(conversationId),
    staleTime: 30_000,
  })
}

export function useBranches(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.branches.ofProject(projectId),
    queryFn: () =>
      api.get<{ branches: string[]; current: string | null }>(
        `/api/projects/${projectId}/branches`,
      ),
    enabled: Boolean(projectId),
    staleTime: 30_000,
  })
}

/**
 * Ce qu'une branche apporte depuis la base (S6) : le tiroir « Diff avec la base ».
 * Désactivée tant qu'une des deux références manque.
 */
export const compareKey = (projectId: string | undefined, base: string | null, head: string | null) =>
  ['compare', projectId, base, head]

export function useCompare(projectId: string | undefined, base: string | null, head: string | null) {
  return useQuery({
    queryKey: compareKey(projectId, base, head),
    queryFn: () =>
      api.get<CompareDto>(
        `/api/projects/${projectId}/compare?base=${encodeURIComponent(base ?? '')}&head=${encodeURIComponent(head ?? '')}`,
      ),
    enabled: Boolean(projectId && base && head),
    staleTime: 30_000,
  })
}

export const cleanupPlanKey = (projectId: string, path: string | null) => ['worktree-cleanup', projectId, path]

const cleanupPlanQuery = (projectId: string, path: string | null) => ({
  queryKey: cleanupPlanKey(projectId, path),
  queryFn: () =>
    api.get<WorktreeCleanupPlanDto>(`/api/projects/${projectId}/worktrees/cleanup?path=${encodeURIComponent(path ?? '')}`),
  enabled: path !== null,
  // Relu à chaque ouverture : ce qui tourne dans l'arbre change d'une minute à l'autre.
  staleTime: 0,
  gcTime: 0,
})

/** Ce que le nettoyage ferait d'un arbre, lu à l'ouverture de la confirmation. */
export function useWorktreeCleanupPlan(projectId: string, path: string | null) {
  return useQuery(cleanupPlanQuery(projectId, path))
}

/**
 * Les plans de plusieurs arbres, pour le dialogue « Nettoyer » de Travail : la fonction
 * rend celui d'un chemin, `undefined` tant qu'il se lit, `null` s'il n'a pas pu l'être.
 */
export function useWorktreeCleanupPlans(projectId: string, paths: string[]): (path: string) => WorktreeCleanupPlanDto | null | undefined {
  return useQueries({
    // Un plan qui échoue le dit tout de suite : le dialogue n'attend pas trois essais.
    queries: paths.map((path) => ({ ...cleanupPlanQuery(projectId, path), retry: false })),
    combine: (results) => {
      // Par le chemin demandé : celui que le serveur rend peut être normalisé.
      const byPath = new Map(results.map((result, index) => [paths[index]!, result.data ?? (result.isError ? null : undefined)] as const))
      return (path: string) => byPath.get(path)
    },
  })
}

export function useCleanWorktree(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { path: string; deleteBranch: boolean; stopServices: boolean; requireStates?: WorktreeState[] }) =>
      api.post<WorktreeCleanupResultDto>(`/api/projects/${projectId}/worktrees/cleanup`, input),
    // Un refus aussi : l'arbre a bougé depuis que la liste l'a jugé, elle doit le montrer.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktrees(projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktreeStatus.ofProject(projectId) })
      // Celle du portefeuille aussi : Travail y nettoie projet par projet.
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktreeStatus.all, exact: true })
      void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all })
      void queryClient.invalidateQueries({ queryKey: queryKeys.branches.all })
      void queryClient.invalidateQueries({ queryKey: queryKeys.services.all })
    },
  })
}

/**
 * Supprime en lot des branches fusionnées (S8). Le serveur rejuge chacune et rend
 * celles qui restent avec leur raison (`branchCleanup.refused.<raison>`), à dire une à
 * une. Le geste s'annule depuis l'onglet Git du projet.
 */
export function useCleanBranches(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (names: string[]) =>
      api.post<BranchCleanupResultDto>(`/api/projects/${projectId}/branches/cleanup`, { names }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktreeStatus.ofProject(projectId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.worktreeStatus.all, exact: true })
      void queryClient.invalidateQueries({ queryKey: queryKeys.branches.ofProject(projectId) })
      // Le bandeau « Annuler » de l'onglet Git du projet.
      void queryClient.invalidateQueries({ queryKey: queryKeys.git.state(projectScope(projectId)) })
    },
  })
}
