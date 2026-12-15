import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isSentinel, newSentinel } from '../environments/confined/egress/gateway.js'
import { GROK_SENTINEL_PREFIX } from '../environments/confined/egress/masking.js'
import { bringNewest, dropLinks, keepConversations, mirrorPersonal, readJsonObject, writePrivateJson, type Mirrored } from '../platform/account-home.js'

/**
 * Le `GROK_HOME` d'un compte de Solera, sur le modèle de `CodexAccountHomes` et voir
 * `platform/account-home.ts`.
 *
 * Un dossier par compte, sans aucun lien : la connexion et les caches que Grok remplit
 * d'après elle (catalogue, réglages distants), la configuration de l'utilisateur recopiée
 * sans ses secrets, ses règles globales et ses skills. Sa mémoire (`memory-v2/`) reste
 * celle du compte.
 *
 * Une session se reprend d'un compte à l'autre parce que Solera recopie son dossier
 * (`sessions/<dossier encodé>/<id>/`) au même chemin dans le home qui la reprend. Pas
 * sondé avec un compte connecté : Grok refuse d'ouvrir une session sans connexion.
 *
 * Masquage du jeton (D12, #679) : une session confinée d'un compte à clé d'API part sur
 * le home masqué du compte, son jumeau dont l'`auth.json` ne porte qu'une sentinelle. Le
 * home du compte, qui tient la vraie clé, n'est alors pas monté. Ses sessions passent
 * d'un home à l'autre comme d'un compte à l'autre ; sa mémoire, propre à chaque home, non.
 */

/** `$GROK_HOME` du serveur, à défaut `~/.grok` : là où vit la connexion du CLI. */
export function userGrokHome(): string {
  return process.env.GROK_HOME || join(homedir(), '.grok')
}

const MIRRORED: Mirrored[] = [
  { name: 'config.toml', kind: 'config' },
  { name: 'rules', kind: 'dir' },
  { name: 'skills', kind: 'dir' },
]

/**
 * L'entrée d'une clé d'API dans l'`auth.json` de Grok, à côté de celles des connexions,
 * qui portent le nom de leur émetteur (`https://auth.x.ai::<client>`) et passent devant
 * elle (`store_api_key` dans ses sources, sondé sur 1.0.62).
 */
const API_KEY_SCOPE = 'xai::api_key'

/** L'`auth.json` d'un home qui ne porte que la clé `key`, sous la forme que Grok écrit. */
export function apiKeyAuth(key: string): Record<string, unknown> {
  return { [API_KEY_SCOPE]: { key, auth_mode: 'api_key', create_time: new Date().toISOString(), user_id: '' } }
}

/** La clé d'API d'un `auth.json` de Grok ; null s'il n'en porte pas. */
function apiKeyOf(auth: Record<string, unknown> | null): string | null {
  const entry = auth?.[API_KEY_SCOPE] as { key?: unknown; auth_mode?: unknown } | undefined
  if (!entry || entry.auth_mode !== 'api_key') return null
  return typeof entry.key === 'string' && entry.key ? entry.key : null
}

/** La clé que l'`auth.json` de `home` porte seule, sans connexion à côté ; null sinon. */
function soleApiKey(home: string): string | null {
  const auth = readJsonObject(join(home, 'auth.json'))
  return auth && Object.keys(auth).length === 1 ? apiKeyOf(auth) : null
}

/** La sentinelle d'un home masqué, par son chemin ; null s'il n'en porte pas une que Solera a tirée. */
export function maskedGrokSentinelOf(home: string): string | null {
  const key = apiKeyOf(readJsonObject(join(home, 'auth.json')))
  return key && isSentinel(key, GROK_SENTINEL_PREFIX) ? key : null
}

/** Le dossier d'une session sous `root`, ou null. */
export function grokSessionDir(root: string, sessionId: string): string | null {
  // L'identifiant devient un nom de dossier : rien qui sorte de `sessions/`.
  if (!/^[\w-]+$/.test(sessionId)) return null
  const sessions = join(root, 'sessions')
  if (!existsSync(sessions)) return null
  for (const cwd of readdirSync(sessions)) {
    const candidate = join(sessions, cwd, sessionId)
    if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate
  }
  return null
}

export class GrokAccountHomes {
  constructor(private readonly root: string) {}

  path(accountId: string): string {
    return join(this.root, accountId)
  }

  /**
   * Où vont les conversations des comptes supprimés de l'utilisateur, pour qu'un fil né
   * sur l'un d'eux se reprenne encore sur un autre. Un identifiant de compte est un UUID :
   * le nom ne peut pas en croiser un.
   */
  kept(ownerId: string): string {
    return join(this.root, '_conserve', ownerId)
  }

  /** Le home masqué du compte (#679). Un identifiant de compte est un UUID : le nom ne croise pas `_conserve`. */
  masked(accountId: string): string {
    return join(this.root, '_masque', accountId)
  }

  /** Les homes où chercher une conversation de l'utilisateur, hors celui du CLI. */
  sources(ownerId: string, accountIds: string[]): string[] {
    return [this.kept(ownerId), ...accountIds.flatMap((id) => [this.path(id), this.masked(id)])]
  }

  /** Met de côté les conversations du compte, masquées comprises, avant que ses homes disparaissent. */
  keepConversations(accountId: string, ownerId: string): void {
    keepConversations(this.path(accountId), this.kept(ownerId))
    keepConversations(this.masked(accountId), this.kept(ownerId))
  }

  /**
   * La clé d'API du compte ; null pour un compte connecté par grok.com, dont le jeton se
   * rafraîchit et ne se masque pas, même quand son `auth.json` porte aussi une clé : la
   * connexion passe devant elle.
   */
  apiKey(accountId: string): string | null {
    return soleApiKey(this.path(accountId))
  }

  /** La sentinelle du home masqué du compte ; null s'il n'en a pas, ou une que Solera n'a pas tirée. */
  maskedSentinel(accountId: string): string | null {
    return maskedGrokSentinelOf(this.masked(accountId))
  }

  /**
   * Crée le home masqué du compte s'il manque, y recopie ce qui vient de l'utilisateur, et
   * y pose un `auth.json` qui ne porte que la sentinelle. Elle reste la même d'un lancement
   * à l'autre : les sessions du compte partagent ce fichier, et Grok le relit à chaud.
   * L'agent peut l'écrire : ce qu'il y ajoute est retiré, une sentinelle que Solera n'a pas
   * tirée est remplacée. Rend son chemin et sa sentinelle.
   */
  ensureMasked(accountId: string): { home: string; sentinel: string } {
    const home = this.masked(accountId)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    dropLinks(home)
    mirrorPersonal(userGrokHome(), home, MIRRORED)
    // Une sentinelle connue reste, même quand l'agent a écrit à côté : une nouvelle, relue
    // à chaud, couperait les sessions du compte déjà lancées sur l'ancienne.
    const known = this.maskedSentinel(accountId)
    if (known && soleApiKey(home) === known) return { home, sentinel: known }
    const sentinel = known ?? newSentinel(GROK_SENTINEL_PREFIX)
    writePrivateJson(join(home, 'auth.json'), apiKeyAuth(sentinel))
    return { home, sentinel }
  }

  /** Crée le home s'il manque, et y recopie ce qui vient de l'utilisateur. Rend son chemin. */
  ensure(accountId: string): string {
    const home = this.path(accountId)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    dropLinks(home)
    mirrorPersonal(userGrokHome(), home, MIRRORED)
    return home
  }

  /**
   * Amène dans `home` la dernière version de la session, prise dans `sources` : les homes
   * des autres comptes de l'utilisateur, et celui de la connexion du CLI.
   */
  bringSession(home: string, sessionId: string, sources: string[]): void {
    bringNewest(home, sources, (root) => grokSessionDir(root, sessionId))
  }

  /** Vrai quand le home porte une connexion, c'est-à-dire un `auth.json`. */
  connected(accountId: string): boolean {
    return existsSync(join(this.path(accountId), 'auth.json'))
  }
}
