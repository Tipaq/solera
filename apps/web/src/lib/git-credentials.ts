import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { GitCredentialListDto, GitRepoDto, GitRepoListDto, PutGitCredentialBody } from '@solera/protocol'
import { api } from './api'
import { queryKeys } from './query-keys'

/**
 * Accès aux forges git du compte courant.
 *
 * Comme pour les secrets, aucun hook ne lit un jeton : l'API n'en rend aucun. Ce qui
 * change ici, c'est que le jeton sert à quelque chose de visible, la liste des dépôts,
 * et que cette liste est la seule preuve à l'écran qu'il fonctionne.
 */

const CREDENTIALS_KEY = ['git-credentials']

/**
 * Un hôte tel que le serveur l'attend, depuis ce qu'on a pu coller : une adresse copiée
 * du navigateur (`https://gitlab.exemple.fr/groupe/projet`) donne `gitlab.exemple.fr`.
 * Le port est retiré comme le helper le retire : la credential vaut pour l'hôte seul.
 */
export function normalizeHost(input: string): string {
  return (
    input
      .trim()
      .toLowerCase()
      .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
      .replace(/^[^@/]*@/, '')
      .split(/[/?#]/)[0]
      ?.replace(/:\d+$/, '') ?? ''
  )
}

export function useGitCredentials() {
  return useQuery({
    queryKey: CREDENTIALS_KEY,
    queryFn: () => api.get<GitCredentialListDto>('/api/git-credentials'),
  })
}

export function usePutGitCredential() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: PutGitCredentialBody) => api.put<void>('/api/git-credentials', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: CREDENTIALS_KEY })
      // Le catalogue affiché a été constitué avec le jeton précédent.
      void queryClient.invalidateQueries({ queryKey: queryKeys.gitRepos.all })
    },
  })
}

export function useDeleteGitCredential() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (host: string) =>
      api.delete<void>(`/api/git-credentials/${encodeURIComponent(host)}`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: CREDENTIALS_KEY })
      void queryClient.invalidateQueries({ queryKey: queryKeys.gitRepos.all })
    },
  })
}

/**
 * Dépôts accessibles avec les jetons des forges qui savent les lister, filtrés par la
 * saisie, un hôte après l'autre.
 *
 * Le filtrage se fait sur le serveur, sur une liste qu'il garde en cache : c'est ce qui
 * permet d'interroger à chaque frappe sans épuiser le quota de l'API de la forge. Le
 * résultat est donc gardé par hôte et par requête, chaque frappe étant une clé distincte.
 */
export function useGitRepos(hosts: string[], query: string, enabled: boolean) {
  const results = useQueries({
    queries: hosts.map((host) => ({
      queryKey: queryKeys.gitRepos.search(host, query),
      queryFn: () =>
        api.get<GitRepoListDto>(
          `/api/git-credentials/${encodeURIComponent(host)}/repos?q=${encodeURIComponent(query)}`,
        ),
      enabled,
      // Le cache du serveur est de cinq minutes ; en tenir un plus long ici ne montrerait
      // qu'une liste plus vieille que celle qu'une nouvelle requête aurait rendue.
      staleTime: 60_000,
      // Le résultat précédent reste affiché pendant la frappe suivante : sans ça, la liste
      // clignote à vide entre deux lettres.
      placeholderData: (previous: GitRepoListDto | undefined) => previous,
    })),
  })

  // Une forge injoignable n'éteint pas la liste des autres : ses dépôts manquent, voilà tout.
  const repos: GitRepoDto[] = results.flatMap((result) => result.data?.repos ?? [])
  return {
    repos,
    truncated: results.some((result) => result.data?.truncated),
    isFetching: results.some((result) => result.isFetching),
    // Une nouvelle liste rend l'index de la ligne active arbitraire : l'appelant s'y fie.
    dataKey: results.map((result) => result.dataUpdatedAt).join(','),
  }
}
