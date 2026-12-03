import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { resolveAgentConfig } from '@solera/protocol'
import type {
  AgentConfig,
  AgentKind,
  ConfigLayer,
  NotificationPrefs,
  OnboardingState,
  ProjectDefaults,
  UserSettingsDto,
} from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'


/** `enabled` à faux tant qu'aucune session n'est ouverte : la route répondrait 401. */
export function useUserSettings(enabled = true) {
  return useQuery({
    queryKey: queryKeys.userSettings,
    queryFn: () => api.get<UserSettingsDto>('/api/me/settings'),
    enabled,
  })
}

/**
 * Ce qu'un fil de ce CLI reçoit avant d'avoir rien changé : les défauts du protocole, le
 * compte, puis le projet, champ par champ (#120). Le serveur fait le même calcul ; celui-ci
 * sert aux brouillons, qui n'ont pas encore de conversation.
 */
export function inheritedConfigFor(
  agent: AgentKind,
  settings: UserSettingsDto | undefined,
  project?: { configLayer: ConfigLayer } | null,
): AgentConfig {
  const layers: ConfigLayer[] = []
  if (settings) layers.push(settings.agentLayer)
  if (project) layers.push(project.configLayer)
  return resolveAgentConfig(agent, layers)
}

/** Le défaut d'un CLI, remplacé en bloc : la route ne fusionne pas champ par champ. */
export function useUpdateAgentDefault() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (agentDefault: AgentConfig) =>
      api.patch<UserSettingsDto>('/api/me/settings', { agentDefault }),
    onSuccess: (settings) => queryClient.setQueryData(queryKeys.userSettings, settings),
  })
}

/**
 * Les projets repliés dans la sidebar.
 *
 * Appliqué localement avant la réponse : un chevron qui attend un aller-retour réseau
 * pour tourner donne une sidebar molle, alors que le repli est un geste qu'on répète.
 * La réponse du serveur fait ensuite foi, comme pour toute mutation.
 */
export function useUpdateCollapsedProjects() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (collapsedProjects: string[]) =>
      api.patch<UserSettingsDto>('/api/me/settings', { collapsedProjects }),

    onMutate: async (collapsedProjects) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.userSettings })
      const previous = queryClient.getQueryData<UserSettingsDto>(queryKeys.userSettings)
      if (previous) {
        queryClient.setQueryData(queryKeys.userSettings, { ...previous, collapsedProjects })
      }
      return { previous }
    },

    onError: (_error, _ids, context) => {
      // Le serveur n'a pas pris le repli : l'affichage doit redevenir ce qu'il connaît,
      // sinon un projet resterait fermé chez soi et ouvert au rechargement suivant.
      if (context?.previous) queryClient.setQueryData(queryKeys.userSettings, context.previous)
    },

    onSuccess: (settings) => queryClient.setQueryData(queryKeys.userSettings, settings),
  })
}

/**
 * Les CLI masqués, remplacés en bloc et appliqués sans attendre : le rang disparaît au
 * clic, et revient tel quel si le serveur n'a pas pris le changement.
 */
export function useUpdateHiddenAgents() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (hiddenAgents: AgentKind[]) => api.patch<UserSettingsDto>('/api/me/settings', { hiddenAgents }),
    onMutate: async (hiddenAgents) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.userSettings })
      const previous = queryClient.getQueryData<UserSettingsDto>(queryKeys.userSettings)
      if (previous) queryClient.setQueryData(queryKeys.userSettings, { ...previous, hiddenAgents })
      return { previous }
    },
    onError: (_error, _agents, context) => {
      if (context?.previous) queryClient.setQueryData(queryKeys.userSettings, context.previous)
    },
    onSuccess: (settings) => queryClient.setQueryData(queryKeys.userSettings, settings),
  })
}

/**
 * Les sortes de notifications voulues, remplacées en bloc. Appliquées sans attendre,
 * comme les projets repliés : un interrupteur qui attend le réseau pour basculer
 * semble ne pas avoir pris le clic.
 */
export function useUpdateNotificationPrefs() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (notifications: NotificationPrefs) =>
      api.patch<UserSettingsDto>('/api/me/settings', { notifications }),
    onMutate: async (notifications) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.userSettings })
      const previous = queryClient.getQueryData<UserSettingsDto>(queryKeys.userSettings)
      if (previous) queryClient.setQueryData(queryKeys.userSettings, { ...previous, notifications })
      return { previous }
    },
    onError: (_error, _prefs, context) => {
      if (context?.previous) queryClient.setQueryData(queryKeys.userSettings, context.previous)
    },
    onSuccess: (settings) => queryClient.setQueryData(queryKeys.userSettings, settings),
  })
}

/**
 * L'état de la visite, remplacé en bloc. Appliqué sans attendre : chaque pas l'écrit, et
 * une étape qui attendrait le réseau pour s'afficher donnerait une visite molle.
 */
export function useUpdateOnboarding() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (onboarding: OnboardingState) =>
      api.patch<UserSettingsDto>('/api/me/settings', { onboarding }),
    onMutate: async (onboarding) => {
      await queryClient.cancelQueries({ queryKey: queryKeys.userSettings })
      const previous = queryClient.getQueryData<UserSettingsDto>(queryKeys.userSettings)
      if (previous) queryClient.setQueryData(queryKeys.userSettings, { ...previous, onboarding })
      return { previous }
    },
    onError: (_error, _state, context) => {
      if (context?.previous) queryClient.setQueryData(queryKeys.userSettings, context.previous)
    },
    onSuccess: (settings) => queryClient.setQueryData(queryKeys.userSettings, settings),
  })
}

/** Les défauts des projets à venir, remplacés en bloc. */
export function useUpdateProjectDefaults() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (projectDefaults: ProjectDefaults) =>
      api.patch<UserSettingsDto>('/api/me/settings', { projectDefaults }),
    onSuccess: (settings) => queryClient.setQueryData(queryKeys.userSettings, settings),
  })
}

