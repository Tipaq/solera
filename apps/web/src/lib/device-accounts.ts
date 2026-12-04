import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  CodexAccount,
  CodexAccountListDto,
  CodexLoginStatusDto,
  GrokAccount,
  GrokAccountListDto,
  GrokLoginStatusDto,
} from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/**
 * Comptes supplémentaires des CLI qui se connectent par code d'appareil : Codex et Grok.
 *
 * La connexion est menée par le CLI côté serveur, dans le home du compte : ici on la
 * lance, on affiche le code à saisir, et on relit l'état jusqu'à ce qu'elle aboutisse.
 * Aucun hook ne voit de secret : seule la clé API part, à l'aller.
 *
 * Les deux CLI ont les mêmes routes, sous `/api/<agent>-accounts`, et la même forme de
 * réponse ; seuls le mode de connexion et le nom du forfait diffèrent (`CodexAccount`,
 * `GrokAccount`).
 */

export type DeviceAccountAgent = 'codex' | 'grok'

interface DeviceAccountTypes {
  codex: { account: CodexAccount; list: CodexAccountListDto; login: CodexLoginStatusDto }
  grok: { account: GrokAccount; list: GrokAccountListDto; login: GrokLoginStatusDto }
}

export type DeviceAccount<A extends DeviceAccountAgent = DeviceAccountAgent> = DeviceAccountTypes[A]['account']
type LoginStatus = CodexLoginStatusDto | GrokLoginStatusDto

const accountsKey = (agent: DeviceAccountAgent) => [`${agent}-accounts`]
/** Hors de `accountsKey`, pour la même raison que côté Claude : voir `claude-accounts.ts`. */
const loginKey = (agent: DeviceAccountAgent, id: string) => [`${agent}-login`, id]

const accountsPath = (agent: DeviceAccountAgent) => `/api/${agent}-accounts`
const accountPath = (agent: DeviceAccountAgent, id: string) => `${accountsPath(agent)}/${encodeURIComponent(id)}`

export function useDeviceAccounts<A extends DeviceAccountAgent>(agent: A, enabled = true) {
  return useQuery({
    queryKey: accountsKey(agent),
    queryFn: () => api.get<DeviceAccountTypes[A]['list']>(accountsPath(agent)),
    enabled,
    staleTime: 60 * 60 * 1000,
  })
}

export function useCreateDeviceAccount(agent: DeviceAccountAgent) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { label: string }) => api.post<DeviceAccount>(accountsPath(agent), input),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: accountsKey(agent) }),
  })
}

export function useRenameDeviceAccount(agent: DeviceAccountAgent) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, label }: { id: string; label: string }) => api.patch<void>(accountPath(agent, id), { label }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: accountsKey(agent) }),
  })
}

export function useDeleteDeviceAccount(agent: DeviceAccountAgent) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(accountPath(agent, id)),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: accountsKey(agent) }),
  })
}

/**
 * L'état de la connexion d'un compte, relu toutes les deux secondes tant qu'un code
 * attend d'être saisi : c'est le serveur qui apprend la fin, par le CLI (l'app-server
 * pour Codex, la sortie de `grok login` pour Grok).
 */
export function useDeviceLoginStatus(agent: DeviceAccountAgent, id: string, watch: boolean) {
  const queryClient = useQueryClient()
  return useQuery({
    queryKey: loginKey(agent, id),
    queryFn: async () => {
      const status = await api.get<LoginStatus>(`${accountPath(agent, id)}/login`)
      // C'est la relecture qui apprend que le CLI a fini, le code d'appareil se saisissant
      // ailleurs : la carte doit passer à « Connecté » sans recharger la page.
      if (status.state === 'done') {
        void queryClient.invalidateQueries({ queryKey: accountsKey(agent) })
        void queryClient.invalidateQueries({ queryKey: queryKeys.usage.all })
      }
      return status
    },
    refetchInterval: (query) => (watch || query.state.data?.state === 'pending' ? 2000 : false),
    staleTime: 0,
  })
}

export function useStartDeviceLogin(agent: DeviceAccountAgent, id: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: { type: 'deviceCode' } | { type: 'apiKey'; apiKey: string }) =>
      api.post<LoginStatus>(`${accountPath(agent, id)}/login`, input),
    onSuccess: (status) => {
      queryClient.setQueryData(loginKey(agent, id), status)
      // Une clé API connecte tout de suite : la liste doit le montrer sans attendre.
      void queryClient.invalidateQueries({ queryKey: accountsKey(agent) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.usage.all })
    },
  })
}

/** Annule une attente de code, ou déconnecte un compte prêt : la même route pour les deux. */
export function useStopDeviceLogin(agent: DeviceAccountAgent, id: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => api.delete<void>(`${accountPath(agent, id)}/login`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: loginKey(agent, id) })
      void queryClient.invalidateQueries({ queryKey: accountsKey(agent) })
      void queryClient.invalidateQueries({ queryKey: queryKeys.usage.all })
    },
  })
}
