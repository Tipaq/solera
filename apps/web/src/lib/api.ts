import { SOLERA_REQUEST_HEADER, type ApiError } from '@solera/protocol'
import { translate, translateError } from './i18n'

/**
 * Erreur d'API telle que l'interface l'affiche.
 *
 * Le message est déjà traduit à la construction, et c'est le seul endroit où ça se joue :
 * tous les appels passent par `request`, donc les composants qui affichent `err.message`
 * n'ont rien à savoir de l'i18n. Le `code` reste exposé pour ceux qui distinguent un cas
 * précis plutôt que d'afficher la phrase, et ses `params` pour ceux qui en tirent plus
 * qu'une phrase (le service qui tourne ailleurs, et où).
 */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly params: Record<string, string | number> = {},
  ) {
    super(message)
    this.name = 'ApiRequestError'
  }
}

/**
 * L'erreur que porte une réponse en échec, traduite. Une réponse sans corps exploitable
 * (proxy, coupure) n'a ni code ni message : le statut HTTP est alors tout ce qu'on peut
 * dire honnêtement, à moins que l'appelant n'en sache plus (`fallback` : le geste qui a
 * échoué, le fichier qu'il portait). Exportée pour l'envoi par XHR, qui lit sa réponse
 * lui-même.
 */
export function apiErrorFrom(status: number, parsed: unknown, fallback: ErrorFallback = {}): ApiRequestError {
  const error = (parsed as ApiError | null)?.error
  return new ApiRequestError(
    status,
    error?.code ?? fallback.code ?? 'unknown',
    error
      ? translateError(error.code, error.message, error.params)
      : (fallback.message ?? translate('error.http', { status })),
    error?.params,
  )
}

/** Ce qu'une réponse en échec sans corps exploitable dira à la place de son seul statut. */
export interface ErrorFallback {
  code?: string
  message?: string
}

/** Le corps JSON d'une réponse, `null` s'il est vide ou illisible. */
export function parseBody(text: string): unknown {
  if (text.length === 0) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function send<T>(
  method: string,
  path: string,
  init: RequestInit,
  signal?: AbortSignal,
  fallback?: ErrorFallback,
): Promise<T> {
  const response = await fetch(path, {
    ...init,
    method,
    credentials: 'same-origin',
    headers: { [SOLERA_REQUEST_HEADER]: '1', ...init.headers },
    signal,
  })

  if (response.status === 204) return undefined as T

  const text = await response.text()
  signal?.throwIfAborted()
  if (!response.ok) throw apiErrorFrom(response.status, parseBody(text), fallback)
  return (text.length > 0 ? JSON.parse(text) : null) as T
}

/** Une réponse en succès, à lire autrement qu'en JSON. */
async function fetchRaw(path: string, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    headers: { [SOLERA_REQUEST_HEADER]: '1' },
    signal,
  })
  if (!response.ok) throw apiErrorFrom(response.status, parseBody(await response.text()))
  return response
}

function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return send<T>(
    method,
    path,
    body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
    signal,
  )
}

export const api = {
  /** `signal` annule la requête : un fil qu'on quitte n'a plus à finir de charger. */
  get: <T>(path: string, signal?: AbortSignal) => request<T>('GET', path, undefined, signal),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body?: unknown) => request<T>('PUT', path, body),
  // Un corps sur DELETE : la suppression d'une entrée porte un chemin, qui n'a pas à
  // être encodé dans l'URL alors que les autres opérations du panneau l'envoient ainsi.
  delete: <T>(path: string, body?: unknown) => request<T>('DELETE', path, body),
  /**
   * Un envoi multipart. Le navigateur compose lui-même l'en-tête `content-type`, frontière
   * comprise : le poser à la main casserait le découpage. Avec @fastify/multipart, le
   * fichier vient après les champs qu'il doit lire.
   */
  upload: <T>(path: string, body: FormData, options: { method?: 'POST' | 'PUT'; fallback?: ErrorFallback } = {}) =>
    send<T>(options.method ?? 'POST', path, { body }, undefined, options.fallback),
  /** Le texte brut d'une réponse, pour un contenu qui n'est pas du JSON. */
  text: async (path: string, signal?: AbortSignal) => (await fetchRaw(path, signal)).text(),
  /** Les octets d'une réponse : un fichier à enregistrer ou à partager. */
  blob: async (path: string, signal?: AbortSignal) => (await fetchRaw(path, signal)).blob(),
}