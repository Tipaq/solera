import { useQuery } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import type { ForwardedPortDto, WebPageDto } from '@solera/protocol'
import { api } from './api'
import { setPanelOpen, setPanelTab } from './panel'
import { queryKeys } from './query-keys'

/**
 * La vue *Web* du panneau : la page ouverte, son historique et son mode, par portée.
 *
 * Deux modes, parce qu'aucun ne suffit seul. *Lecture* : le serveur lit la page et en
 * rend le texte — ça marche sur presque tout, mais pas sur une application. *Direct* :
 * un cadre — la vraie page, mais la plupart des sites refusent d'y être affichés. Les
 * aperçus locaux, eux, l'acceptent et n'ont rien d'un article : ils partent en direct.
 *
 * Hors de React comme les onglets de l'éditeur : c'est le fil qui ouvre une page, et le
 * panneau qui la montre. Non persisté, pour la même raison qu'eux.
 */

export type WebMode = 'reader' | 'live'

interface WebState {
  history: string[]
  index: number
  mode: WebMode
}

const byScope = new Map<string, WebState>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Un aperçu qui tourne sur la machine : c'est une application, pas un article. */
export function isLocal(url: string): boolean {
  try {
    const { hostname } = new URL(url)
    return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1'
      || hostname === '[::1]' || hostname.endsWith('.ts.net') || /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./.test(hostname)
  } catch {
    return false
  }
}

/** Un Storybook de design system, relayé par Solera sous `/ds/<jeton>/` (carte #63). */
export function isRelayed(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.origin === window.location.origin && parsed.pathname.startsWith('/ds/')
  } catch {
    return false
  }
}

/** Ce que l'on tape dans la barre devient une adresse : le schéma manquant est https. */
export function normalizeAddress(input: string): string | null {
  const value = input.trim()
  if (!value) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `${isLocal(`http://${value}`) ? 'http' : 'https'}://${value}`
  try {
    const url = new URL(withScheme)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export function useWebPane(scope: string): WebState | null {
  return useSyncExternalStore(subscribe, () => byScope.get(scope) ?? null, () => null)
}

/**
 * Va à une adresse dans la vue : l'historique en avant est oublié, comme ailleurs.
 *
 * Le mode suit qui navigue. Un lien suivi dans la vue garde celui qu'on y a choisi —
 * lire un article puis basculer en direct à son premier lien serait une surprise.
 * Une page ouverte depuis le fil (`fresh`) le choisit d'après son adresse.
 */
export function navigateWeb(scope: string, url: string, fresh = false): void {
  const current = byScope.get(scope)
  const history = current ? [...current.history.slice(0, current.index + 1), url] : [url]
  byScope.set(scope, {
    history,
    index: history.length - 1,
    mode: fresh || !current ? (isLocal(url) || isRelayed(url) ? 'live' : 'reader') : current.mode,
  })
  emit()
}

/** Ouvre une page dans le panneau, depuis le fil ou une carte d'outil. */
export function openWebPage(scope: string, url: string): void {
  navigateWeb(scope, url, true)
  setPanelTab('web')
  setPanelOpen(true)
}

export function stepWeb(scope: string, delta: -1 | 1): void {
  const current = byScope.get(scope)
  if (!current) return
  const index = current.index + delta
  if (index < 0 || index >= current.history.length) return
  byScope.set(scope, { ...current, index })
  emit()
}

export function setWebMode(scope: string, mode: WebMode): void {
  const current = byScope.get(scope)
  if (!current || current.mode === mode) return
  byScope.set(scope, { ...current, mode })
  emit()
}

/** Ferme la page : l'onglet disparaît avec elle. */
export function closeWeb(scope: string): void {
  if (!byScope.delete(scope)) return
  setPanelTab('files')
  emit()
}

/**
 * La page ouverte, lue par le serveur. En *Direct*, seuls ses en-têtes : le cadre veut
 * savoir s'il s'affichera, et l'extraction de l'article coûterait pour rien.
 */
export function useWebPage(url: string | null, mode: WebMode) {
  const frame = mode === 'live'
  return useQuery({
    queryKey: queryKeys.webPage.view(url, frame),
    queryFn: () => api.get<WebPageDto>(`/api/web/read?url=${encodeURIComponent(url ?? '')}${frame ? '&frame=1' : ''}`),
    // Un Storybook relayé est encadrable par construction, et le serveur ne saurait
    // pas joindre l'origine publique de Solera pour le vérifier.
    enabled: url !== null && !(frame && isRelayed(url)),
    staleTime: 5 * 60_000,
    retry: false,
  })
}

/**
 * Le conteneur dont une session cite les ports : le dev container du projet, ou pour
 * une session confinée celui qu'elle a à elle (#145). Null hors conteneur.
 */
export type PortsSource = { projectId: string } | { conversationId: string }

/**
 * Les ports d'un conteneur, et où l'hôte sert chacun (#141). Relevés tant que la vue est
 * ouverte : un `npm run dev` lancé dans le conteneur doit y apparaître.
 */
export function useForwardedPorts(source: PortsSource | null, enabled: boolean) {
  const path = !source
    ? null
    : 'projectId' in source
      ? `/api/projects/${source.projectId}/ports`
      : `/api/conversations/${source.conversationId}/ports`
  return useQuery({
    queryKey:
      source && 'projectId' in source
        ? queryKeys.ports('project', source.projectId)
        : queryKeys.ports('conversation', source?.conversationId),
    queryFn: () => api.get<ForwardedPortDto[]>(path!),
    enabled: enabled && path !== null,
    refetchInterval: 3000,
  })
}

/** Les adresses de la boucle locale : celles qu'un agent du conteneur cite pour son serveur. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '0.0.0.0'])

/**
 * Le port du conteneur qu'une adresse désigne, et l'adresse de l'hôte où il est servi.
 * L'agent cite le port qu'il écoute : pris sur l'hôte, ce port y est servi sous un autre
 * numéro, et le cadre doit aller à celui-là.
 */
export function containerPortOf(
  url: string,
  ports: ForwardedPortDto[] | undefined,
): { port: ForwardedPortDto; served: string | null } | null {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (!LOOPBACK.has(parsed.hostname)) return null
  const number = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80))
  const port = ports?.find((entry) => entry.host === null && entry.containerPort === number)
  if (!port) return null
  if (port.url) {
    // Publié ailleurs que sur cette machine (la machine d'un pod sur le tailnet, #309).
    // Le chemin s'affecte : lu comme relatif, un `//hôte/…` changerait d'hôte.
    const served = new URL(port.url)
    served.pathname = parsed.pathname
    served.search = parsed.search
    served.hash = parsed.hash
    return { port, served: served.href }
  }
  if (port.hostPort === null) return { port, served: null }
  const served = new URL(parsed.href)
  if (served.hostname === '0.0.0.0') served.hostname = 'localhost'
  if (port.protocol === 'https') served.protocol = 'https:'
  served.port = String(port.hostPort)
  return { port, served: served.href }
}
