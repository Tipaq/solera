import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  MAX_PROJECT_IMAGE_BYTES,
  type CloneJobDto,
  type ProjectInstructionsMode,
  type ProjectDevcontainerDto,
  type ProjectDto,
  type ProjectEnvironmentsDto,
  type ProjectPrototypesDto,
} from '@solera/protocol'
import { ApiRequestError, api } from './api'
import { translate } from './i18n'
import { queryKeys } from './query-keys'


/** `enabled` à faux tant qu'aucune session n'est ouverte, comme sur la visite. */
export function useProjects(enabled = true) {
  return useQuery({
    queryKey: queryKeys.projects.all,
    queryFn: () => api.get<ProjectDto[]>('/api/projects'),
    staleTime: 30_000,
    enabled,
  })
}

/**
 * Les projets archivés seuls, que `/api/projects` tait : la colonne en a besoin pour
 * nommer le groupe des sessions qui y sont restées. Demandés seulement quand il y en a.
 */
export function useArchivedProjects(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.projects.archived,
    queryFn: async () => (await api.get<ProjectDto[]>('/api/projects?archived=1')).filter((project) => project.archivedAt),
    staleTime: 60_000,
    enabled,
  })
}

/**
 * L'environnement par défaut d'un projet, et ceux qu'on peut y choisir. Sous la clé des
 * projets : régler le projet l'invalide avec eux.
 */
export function useProjectEnvironments(projectId: string | undefined) {
  return useQuery({
    queryKey: queryKeys.projects.environments(projectId),
    queryFn: () => api.get<ProjectEnvironmentsDto>(`/api/projects/${projectId}/environments`),
    staleTime: 30_000,
    enabled: projectId !== undefined,
  })
}

/**
 * Le `devcontainer.json` d'un projet (#143) : celui du dépôt, ou celui que Solera garde
 * pour lui. Sous la clé des projets, comme ses environnements, qu'il change.
 */
export function useProjectDevcontainer(projectId: string) {
  return useQuery({
    queryKey: queryKeys.projects.devcontainer(projectId),
    queryFn: () => api.get<ProjectDevcontainerDto>(`/api/projects/${projectId}/devcontainer`),
  })
}

/** Écrit (`content`) ou retire (`null`) le `devcontainer.json` que Solera garde. */
export function useSetProjectDevcontainer(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (content: string | null) =>
      content === null
        ? api.delete<{ ok: true }>(`/api/projects/${projectId}/devcontainer`)
        : api.put<{ ok: true }>(`/api/projects/${projectId}/devcontainer`, { content }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  })
}

/** Fait confiance au `devcontainer.json` du dépôt, tel que son empreinte `hash` le désigne (#402). */
export function useTrustProjectDevcontainer(projectId: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (hash: string) => api.post<{ ok: true }>(`/api/projects/${projectId}/devcontainer/trust`, { hash }),
    // Refusée parce que les fichiers ont changé : la relecture montre les nouveaux.
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.devcontainer(projectId) }),
  })
}

/** Un dossier déjà là (`workspacePath`), ou un dossier à créer dans `parentDir`. */
export type CreateProjectInput = (
  | { name: string; workspacePath: string; visibility: 'private' | 'shared' }
  | { name: string; parentDir: string; directory: string; visibility: 'private' | 'shared' }
) & { instructionsMode?: ProjectInstructionsMode }

export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateProjectInput) => api.post<ProjectDto>('/api/projects', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      // Le serveur mémorise le dossier parent d'un projet créé de zéro : le formulaire
      // suivant doit le proposer sans attendre un rechargement.
      void queryClient.invalidateQueries({ queryKey: queryKeys.userSettings })
    },
  })
}

export interface StartCloneInput {
  url: string
  name: string
  parentDir: string
  directory: string
  visibility: 'private' | 'shared'
  instructionsMode?: ProjectInstructionsMode
}

export function useStartClone() {
  return useMutation({
    mutationFn: (input: StartCloneInput) => api.post<CloneJobDto>('/api/projects/clone', input),
  })
}

/**
 * Avancement d'un clone.
 *
 * Interrogé à la seconde plutôt que reçu par le WebSocket : le hub est indexé par
 * conversation, et un flux qui dure une minute à la création d'un projet ne justifie pas
 * d'y ouvrir une famille d'événements.
 */
export function useCloneJob(id: string | null) {
  const queryClient = useQueryClient()

  return useQuery({
    queryKey: queryKeys.clone(id),
    queryFn: async () => {
      const job = await api.get<CloneJobDto>(`/api/projects/clone/${id}`)
      // Le projet n'existe qu'à la fin du clone : c'est le moment, et le seul, où la
      // liste affichée est périmée.
      if (job.status === 'done') void queryClient.invalidateQueries({ queryKey: queryKeys.projects.all })
      return job
    },
    enabled: id !== null,
    refetchInterval: (query) => (query.state.data?.status === 'running' ? 1000 : false),
  })
}

/**
 * Ordre manuel des projets.
 *
 * Appliqué localement avant la réponse du serveur : un glisser-déposer qui attend un
 * aller-retour réseau se voit, et se voit mal.
 */
export function useReorderProjects() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (ids: string[]) => api.post<{ ok: true }>('/api/projects/order', { ids }),

    onMutate: async (ids) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.projects.all })
      const previous = queryClient.getQueryData<ProjectDto[]>(queryKeys.projects.all)
      if (!previous) return { previous }

      const byId = new Map(previous.map((entry) => [entry.id, entry]))
      const next = ids.map((id) => byId.get(id)).filter((entry) => entry !== undefined)
      queryClient.setQueryData(queryKeys.projects.all, next)

      return { previous }
    },

    onError: (_error, _ids, context) => {
      // Le serveur a refusé : l'ordre affiché doit redevenir celui qu'il connaît.
      if (context?.previous) queryClient.setQueryData(queryKeys.projects.all, context.previous)
    },

    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  })
}

/**
 * Les candidats du projet : des composants créés dans ses prototypes faute de les
 * trouver dans le design system lié, qui attendent qu'on décide de leur sort.
 */
export function useProjectPrototypes(projectId: string, linked: boolean) {
  return useQuery({
    queryKey: queryKeys.projects.prototypes(projectId),
    queryFn: () => api.get<ProjectPrototypesDto>(`/api/projects/${projectId}/prototypes`),
    enabled: linked,
  })
}

export function useUpdateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, ...patch }: { id: string } & Record<string, unknown>) =>
      api.patch<{ ok: true }>(`/api/projects/${id}`, patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  })
}

/** Côté du carré auquel une image matricielle est ramenée avant l'envoi. */
const IMAGE_SIDE = 256

/**
 * Ramène une photo ou une capture à un petit carré PNG.
 *
 * L'image s'affiche en quelques dizaines de pixels : envoyer les mégaoctets d'une photo
 * de téléphone ferait buter sur le plafond du serveur pour rien. Le carré est obtenu par
 * des marges transparentes et non par un rognage, qui couperait un logo allongé. Un SVG
 * part tel quel, et un fichier que le navigateur ne sait pas décoder aussi : le serveur
 * dira ce qu'il en pense.
 */
async function shrinkImage(file: File): Promise<Blob> {
  if (file.type === 'image/svg+xml') return file

  const bitmap = await createImageBitmap(file).catch(() => null)
  if (!bitmap) return file

  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = IMAGE_SIDE
  const scale = Math.min(IMAGE_SIDE / bitmap.width, IMAGE_SIDE / bitmap.height)
  const width = bitmap.width * scale
  const height = bitmap.height * scale
  canvas
    .getContext('2d')
    ?.drawImage(bitmap, (IMAGE_SIDE - width) / 2, (IMAGE_SIDE - height) / 2, width, height)
  bitmap.close()

  return new Promise((resolve) => canvas.toBlob((blob) => resolve(blob ?? file), 'image/png'))
}

export function useSetProjectImage() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async ({ id, file }: { id: string; file: File }) => {
      const image = await shrinkImage(file)
      if (image.size > MAX_PROJECT_IMAGE_BYTES) {
        throw new ApiRequestError(
          413,
          'project_image_too_large',
          translate('error.project_image_too_large', {
            maxKb: Math.round(MAX_PROJECT_IMAGE_BYTES / 1024),
          }),
        )
      }

      const body = new FormData()
      body.append('file', image, file.name)
      await api.upload<void>(`/api/projects/${id}/image`, body, { method: 'PUT' })
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  })
}

export function useRemoveProjectImage() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/api/projects/${id}/image`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  })
}

export function useDeleteProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/api/projects/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.projects.all }),
  })
}
