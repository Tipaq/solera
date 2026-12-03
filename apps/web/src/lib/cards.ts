import { useIsMutating, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState } from 'react'
import {
  parseSubtasks,
  type CardColumn,
  type CardConversationDto,
  type CardDto,
  type CardLinkDto,
  type CardNoteDto,
  type CardRelationKind,
  type CardSearchDto,
  type ProjectDto,
} from '@solera/protocol'
import { api } from './api'
import { useDebounced } from './search'
import { queryKeys } from './query-keys'


export function useCards(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.cards.ofProject(projectId ?? ''),
    queryFn: () => api.get<CardDto[]>(`/api/projects/${projectId}/cards`),
    enabled: Boolean(projectId),
    staleTime: 15_000,
  })
}

/**
 * Les cartes de plusieurs projets, chacune sachant d'où elle vient.
 *
 * Une requête par projet, parce que c'est ce que le serveur offre — `/api/cards` n'existe
 * pas, et `/api/cards/search` ne rend que des extraits sans colonne ni session. La liste
 * des projets est courte, et `useQueries` partage le cache avec `useCards` : ouvrir le
 * board d'un projet après le board global ne relit rien.
 *
 * Le projet voyage avec la carte plutôt qu'à côté : le board global mêle les cartes dans
 * quatre colonnes, et chaque tuile doit pouvoir dire d'où elle sort sans que l'appelant
 * garde une table de correspondance à jour.
 */
export function useAllCards(projects: ProjectDto[]): {
  cards: (CardDto & { project: ProjectDto })[]
  isPending: boolean
} {
  const queries = useQueries({
    queries: projects.map((project) => ({
      queryKey: queryKeys.cards.ofProject(project.id),
      queryFn: () => api.get<CardDto[]>(`/api/projects/${project.id}/cards`),
      staleTime: 15_000,
    })),
  })

  // Les dépendances sont les horodatages de réponse : le tableau que rend `useQueries`
  // est recomposé à chaque rendu, et le mémoriser dessus ne mémoriserait rien.
  const stamps = queries.map((query) => query.dataUpdatedAt).join(',')
  const pending = queries.some((query) => query.isPending)

  return useMemo(
    () => ({
      cards: projects.flatMap((project, index) =>
        (queries[index]?.data ?? []).map((card) => ({ ...card, project })),
      ),
      isPending: pending,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projects, stamps, pending],
  )
}

/**
 * Les cartes de tous les projets visibles, pour la palette.
 *
 * Sans saisie, les dernières touchées : la palette au repos propose ce qu'on rouvre.
 * La frappe est amortie comme la recherche dans les messages — une requête par lettre
 * traverse tous les projets pour un résultat qu'on ne lit pas encore.
 */
export function useCardSearch(query: string, enabled: boolean) {
  const settled = useDebounced(query.trim())
  return useQuery({
    queryKey: queryKeys.cardSearch(settled),
    queryFn: () => api.get<CardSearchDto>(`/api/cards/search?q=${encodeURIComponent(settled)}`),
    enabled,
    staleTime: 15_000,
  })
}

export function useCreateCard(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: {
      title: string
      description?: string
      column?: CardColumn
      parentId?: string
      /** L'échéance, en minuit local du jour. */
      dueAt?: number | null
      /** Le drapeau « jalon » ; refusé avec une parente. */
      milestone?: boolean
    }) =>
      api.post<CardDto>(`/api/projects/${projectId}/cards`, input),
    onSuccess: (card) => {
      // Posée dans la liste avant la relecture : qui crée une carte l'ouvre dans la
      // foulée, et la chercher dans une liste qui ne la connaît pas encore ne l'ouvrirait
      // qu'au retour de la requête, la vue sautant d'un coup.
      queryClient.setQueryData<CardDto[]>(queryKeys.cards.ofProject(projectId), (cards) => (cards ? [...cards, card] : cards))
      return queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
    },
  })
}

export function useUpdateCard(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: ['update-card', projectId],
    mutationFn: ({
      id,
      ...patch
    }: {
      id: string
      title?: string
      description?: string
      column?: CardColumn
      /** `null` enlève l'échéance ; absent la laisse telle quelle. */
      dueAt?: number | null
      /** `null` détache la carte de sa parente. */
      parentId?: string | null
      /** Pose ou lève l'état « à préciser » ; le poser ramène la carte en « à faire ». */
      toClarify?: boolean
      /** Coche ou décoche « C'est un jalon » ; refusé sur une enfant ou une carte qui a des enfants. */
      milestone?: boolean
    }) => api.patch<CardDto>(`/api/cards/${id}`, patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/**
 * Le tri d'une carte venue de l'extérieur : l'accepter, la rattacher à une parente (ce
 * qui l'accepte aussi), ou la refuser.
 */
export function useTriageCard(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, action, parentId }: { id: string; action: 'accept' | 'refuse'; parentId?: string }) =>
      api.post<CardDto>(`/api/cards/${id}/${action}`, action === 'accept' && parentId ? { parentId } : {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/**
 * Déplace une carte d'une colonne à l'autre sans savoir d'avance de quel projet.
 *
 * Le board global mêle les cartes de tous les projets : il n'a pas un `projectId` à
 * passer à `useUpdateCard`, il en a un par carte. La variable le porte donc, et c'est
 * elle qui dit quelle liste relire.
 *
 * Le **rang** n'y est pas, et ce n'est pas un oubli : dans une colonne qui mêle cinq
 * projets, le rang n'a plus de sens — la position d'une carte s'entend dans son propre
 * board, et c'est là qu'on la règle.
 *
 * La carte change de colonne **dans le cache** avant la réponse : lâchée dans une
 * colonne, une tuile qui revenait à la sienne le temps d'un aller-retour faisait croire
 * que le dépôt n'avait pas pris. Un refus la remet où elle était.
 */
export function useMoveCard() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, column }: { id: string; projectId: string; column: CardColumn }) =>
      api.patch<CardDto>(`/api/cards/${id}`, { column }),
    onMutate: async ({ id, projectId, column }) => {
      const key = queryKeys.cards.ofProject(projectId)
      await queryClient.cancelQueries({ queryKey: key })
      const before = queryClient.getQueryData<CardDto[]>(key)
      queryClient.setQueryData<CardDto[]>(key, (cards) =>
        cards?.map((card) => (card.id === id ? { ...card, column, columnSince: Date.now() } : card)),
      )
      return { before }
    },
    onError: (_error, { projectId }, context) => {
      if (context?.before) queryClient.setQueryData(queryKeys.cards.ofProject(projectId), context.before)
    },
    onSettled: (_card, _error, { projectId }) =>
      queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/**
 * Coche ou décoche une sous-tâche de la description.
 *
 * L'indice et le libellé plutôt que la description entière : la carte est éditée
 * ailleurs, par une autre session ou dans un autre onglet, et renvoyer tout le texte
 * pour une case écraserait ce qu'on n'a pas lu. Le serveur refuse en 409 quand la
 * n-ième case ne dit plus ce qu'elle disait, et le board se recharge.
 */
export function useToggleSubtask(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: ['toggle-subtask', cardId],
    mutationFn: (task: { index: number; checked: boolean; label: string }) =>
      api.post<CardDto>(`/api/cards/${cardId}/subtasks`, task),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
    onError: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/**
 * Les cases d'une carte, cochables : la fiche (#199) et l'onglet Projet (#229) les
 * lisent par ici.
 *
 * Pendant l'écriture, la case dit déjà ce qu'on a demandé, posé dans le même rendu que
 * le clic : la mutation n'est en cours qu'un tour plus tard, et une case contrôlée
 * reviendrait d'ici là. Oublié une fois la liste relue, réussite ou échec.
 */
export function useCardSubtasks(projectId: string, card: Pick<CardDto, 'id' | 'description'>) {
  const toggle = useToggleSubtask(projectId, card.id)
  const [asked, setAsked] = useState<{ index: number; checked: boolean } | null>(null)
  const subtasks = parseSubtasks(card.description).map((task) =>
    asked?.index === task.index ? { ...task, checked: asked.checked } : task,
  )
  const check = (task: { index: number; label: string }, checked: boolean, onError?: () => void) => {
    setAsked({ index: task.index, checked })
    toggle.mutate({ index: task.index, checked, label: task.label }, { onSettled: () => setAsked(null), onError })
  }
  return {
    subtasks,
    done: subtasks.filter((task) => task.checked).length,
    check,
    pending: toggle.isPending,
    failed: toggle.isError,
  }
}

/**
 * Promeut une sous-tâche en carte sœur (#71). Le serveur vérifie la ligne comme pour
 * cocher, et refuse en 409 quand elle a changé : le board se recharge alors aussi.
 */
export function usePromoteSubtask(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (task: { index: number; label: string; title: string; blocks: boolean }) =>
      api.post<{ card: CardDto; created: CardDto }>(`/api/cards/${cardId}/subtasks/promote`, task),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/** Pose le lien « cette carte bloque celle-là », qui survit aux réécritures du texte. */
export function useAddCardBlock(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (blockedId: string) =>
      api.post<CardDto>(`/api/cards/${cardId}/blocks`, { blockedId }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

export function useRemoveCardBlock(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (blockedId: string) =>
      api.delete<CardDto>(`/api/cards/${cardId}/blocks/${blockedId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/** Un lien informatif (#109) : « liée à », ou « doublon de » vers l'originale. */
export function useAddCardRelation(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (link: { kind: CardRelationKind; targetId: string }) =>
      api.post<CardDto>(`/api/cards/${cardId}/relations`, link),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

export function useRemoveCardRelation(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (link: { kind: CardRelationKind; targetId: string }) =>
      api.delete<CardDto>(`/api/cards/${cardId}/relations/${link.kind}/${link.targetId}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) }),
  })
}

/** Une carte rouverte attend sa sauvegarde en vol avant d'en lancer une autre. */
export function useCardSaving(cardId: string) {
  return useIsMutating({
    mutationKey: ['update-card'],
    predicate: (mutation) => (mutation.state.variables as { id?: string } | undefined)?.id === cardId,
  }) > 0
}

export function useDeleteCard(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/api/cards/${id}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
      // Les conversations rattachées perdent leur puce : leur liste devient fausse, et
      // chacune d'elles aussi — la page d'une session garderait sinon la carte qu'on
      // vient de supprimer, dans son bandeau comme dans sa vue *Projet*.
      void queryClient.invalidateQueries({ queryKey: queryKeys.conversations.all })
      void queryClient.invalidateQueries({ queryKey: queryKeys.conversation.all })
    },
  })
}

/**
 * Cartes citables après un `#`, sans les sessions ni les backlinks que porte le board.
 *
 * `query !== null` plutôt que `query.length > 0` : un `#` seul doit ouvrir la liste,
 * comme le `@` des fichiers.
 */
export function useCardSuggestions(projectId: string | undefined, query: string | null) {
  return useQuery({
    queryKey: queryKeys.cardMentions(projectId, query),
    queryFn: async () => {
      const params = new URLSearchParams({ q: query ?? '' })
      const result = await api.get<{ cards: CardLinkDto[] }>(
        `/api/projects/${projectId}/cards/mentions?${params}`,
      )
      return result.cards
    },
    enabled: Boolean(projectId) && query !== null,
    staleTime: 15_000,
  })
}

const notesKey = (cardId: string) => ['card-notes', cardId]

/**
 * Le fil d'une carte, chargé à part du board.
 *
 * Les notes s'accumulent au fil des sessions et ne servent qu'au panneau ouvert : les
 * embarquer dans la liste ferait payer à chaque affichage du board des textes que
 * personne ne regarde.
 */
export function useCardNotes(cardId: string | undefined) {
  return useQuery({
    queryKey: notesKey(cardId ?? ''),
    queryFn: () => api.get<CardNoteDto[]>(`/api/cards/${cardId}/notes`),
    enabled: Boolean(cardId),
    staleTime: 15_000,
  })
}

export function useAddCardNote(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: ['add-card-note', cardId],
    mutationFn: (body: string) => api.post<CardNoteDto[]>(`/api/cards/${cardId}/notes`, { body }),
    onSuccess: (notes) => {
      queryClient.setQueryData(notesKey(cardId), notes)
      // Le compte affiché sur la tuile vient du board, qui ne sait rien de cet ajout.
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
    },
  })
}

export function useCardNoteSaving(cardId: string) {
  return useIsMutating({ mutationKey: ['add-card-note', cardId] }) > 0
}

export function useDeleteCardNote(projectId: string, cardId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (noteId: string) => api.delete<void>(`/api/card-notes/${noteId}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: notesKey(cardId) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
    },
  })
}

/**
 * Les descendantes d'une carte, d'après la liste chargée : ce qu'on ne peut pas lui
 * donner pour parente, et ce que le filtre du board montre quand on la choisit.
 */
export function descendantIds(cards: readonly CardDto[], id: string): Set<string> {
  const byParent = new Map<string, string[]>()
  for (const card of cards) {
    if (!card.parent) continue
    byParent.set(card.parent.id, [...(byParent.get(card.parent.id) ?? []), card.id])
  }
  const found = new Set<string>()
  const pending = [...(byParent.get(id) ?? [])]
  while (pending.length > 0) {
    const next = pending.pop()!
    if (found.has(next)) continue
    found.add(next)
    pending.push(...(byParent.get(next) ?? []))
  }
  return found
}

/** Les ancêtres d'une carte, de sa parente à la racine. */
export function ancestorIds(cards: readonly CardDto[], card: CardDto): Set<string> {
  const byId = new Map(cards.map((entry) => [entry.id, entry]))
  const found = new Set<string>()
  let cursor = card.parent?.id
  while (cursor && !found.has(cursor)) {
    found.add(cursor)
    cursor = byId.get(cursor)?.parent?.id
  }
  return found
}

/** La session la plus récente de la carte qui n'est pas archivée, celle qu'on reprend. */
export function latestSession(card: CardDto): CardConversationDto | undefined {
  return card.conversations.filter((session) => !session.archivedAt).sort((a, b) => b.createdAt - a.createdAt)[0]
}

/**
 * Le fil où une carte « à préciser » attend des réponses (#67).
 *
 * La plus récente session vivante : c'est elle qui a posé les questions, ou qui les
 * a reprises. Le DTO ne dit pas laquelle a posé l'état, et la plus récente est celle
 * où répondre sans faire relire une conversation déjà dépassée.
 */
export function clarifyingThread(card: CardDto): CardConversationDto | undefined {
  if (card.column !== 'todo' || card.toClarifySince === null) return undefined
  return latestSession(card)
}
