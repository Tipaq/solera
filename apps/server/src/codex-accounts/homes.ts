import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isSentinel, newSentinel } from '../environments/confined/egress/gateway.js'
import { CODEX_SENTINEL_PREFIX } from '../environments/confined/egress/masking.js'
import { bringNewest, dropLinks, keepConversations, mirrorPersonal, readJsonObject, writePrivateJson, type Mirrored } from '../platform/account-home.js'

/**
 * Le `CODEX_HOME` d'un compte de Solera, voir `platform/account-home.ts`.
 *
 * Un dossier par compte, sans aucun lien : `auth.json`, que Codex écrit et rafraîchit
 * lui-même, la configuration de l'utilisateur recopiée sans ses secrets, ses consignes
 * globales et ses skills. Ses mémoires (`memories_1.sqlite`) restent les siennes : Codex
 * en tient une par home, propre au compte.
 *
 * Une conversation se reprend d'un compte à l'autre parce que Solera recopie son fichier
 * (`sessions/AAAA/MM/JJ/rollout-…-<id>.jsonl`) au même chemin dans le home qui la reprend :
 * Codex l'y retrouve, à défaut de l'avoir dans sa base (sondé sur 0.167.0). Un nom ou un
 * chemin différent est refusé.
 *
 * Masquage du jeton (D12, #678) : une session confinée d'un compte à clé d'API part sur
 * le home masqué du compte, son jumeau dont l'`auth.json` ne porte qu'une sentinelle. Le
 * home du compte, qui tient la vraie clé, n'est alors pas monté. Ses fils passent d'un
 * home à l'autre comme d'un compte à l'autre ; ses mémoires, propres à chaque home, non.
 */

/** `$CODEX_HOME` du serveur, à défaut `~/.codex` : là où vit la connexion du CLI. */
export function userCodexHome(): string {
  return process.env.CODEX_HOME || join(homedir(), '.codex')
}

const MIRRORED: Mirrored[] = [
  { name: 'config.toml', kind: 'config' },
  { name: 'AGENTS.md', kind: 'file' },
  { name: 'AGENTS.override.md', kind: 'file' },
  { name: 'rules', kind: 'dir' },
  // `.system` : les skills que Codex installe lui-même dans chaque home.
  { name: 'skills', kind: 'dir', skip: ['.system'] },
]

/** La sentinelle d'un home masqué, par son chemin ; null s'il n'en porte pas une que Solera a tirée. */
export function maskedSentinelOf(home: string): string | null {
  const key = readJsonObject(join(home, 'auth.json'))?.OPENAI_API_KEY
  return typeof key === 'string' && isSentinel(key, CODEX_SENTINEL_PREFIX) ? key : null
}

/** L'`auth.json` d'un home masqué : la sentinelle comme clé d'API, et rien d'autre. */
function maskedAuth(sentinel: string): Record<string, unknown> {
  return { auth_mode: 'apikey', OPENAI_API_KEY: sentinel }
}

/** Vrai quand l'`auth.json` de `home` ne porte que `sentinel`, sans rien que l'agent ait ajouté. */
function isSoleSentinel(home: string, sentinel: string): boolean {
  const auth = readJsonObject(join(home, 'auth.json'))
  return !!auth && isDeepStrictEqual(auth, maskedAuth(sentinel))
}

/** Le fichier d'un thread sous `root`, ou null. */
export function codexThreadFile(root: string, threadId: string): string | null {
  const suffix = `-${threadId}.jsonl`
  const sessions = join(root, 'sessions')
  if (!existsSync(sessions)) return null
  // `sessions/AAAA/MM/JJ/rollout-<date>-<id>.jsonl`, du plus récent au plus ancien.
  const down = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .map((name) => join(dir, name))
  for (const year of down(sessions)) {
    for (const month of down(year)) {
      for (const day of down(month)) {
        const found = readdirSync(day).find((name) => name.startsWith('rollout-') && name.endsWith(suffix))
        if (found) return join(day, found)
      }
    }
  }
  return null
}

export class CodexAccountHomes {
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

  /** Le home masqué du compte (#678). Un identifiant de compte est un UUID : le nom ne croise pas `_conserve`. */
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
   * La clé d'API du compte, telle que `codex login --with-api-key` l'écrit ; null pour une
   * connexion ChatGPT, dont le jeton se rafraîchit et ne se masque pas, même quand son
   * `auth.json` porte aussi une clé échangée.
   */
  apiKey(accountId: string): string | null {
    const auth = readJsonObject(join(this.path(accountId), 'auth.json'))
    if (!auth || auth.auth_mode !== 'apikey') return null
    return typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY ? auth.OPENAI_API_KEY : null
  }

  /** La sentinelle du home masqué du compte ; null s'il n'en a pas, ou une que Solera n'a pas tirée. */
  maskedSentinel(accountId: string): string | null {
    return maskedSentinelOf(this.masked(accountId))
  }

  /**
   * Crée le home masqué du compte s'il manque, y recopie ce qui vient de l'utilisateur, et
   * y pose un `auth.json` qui ne porte que la sentinelle. Elle reste la même d'un lancement
   * à l'autre : les sessions du compte partagent ce fichier. L'agent peut l'écrire : ce
   * qu'il y ajoute est retiré, une valeur que Solera n'a pas tirée est remplacée. Rend son
   * chemin et sa sentinelle.
   */
  ensureMasked(accountId: string): { home: string; sentinel: string } {
    const home = this.masked(accountId)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    dropLinks(home)
    mirrorPersonal(userCodexHome(), home, MIRRORED)
    // Une sentinelle connue reste, même quand l'agent a écrit à côté : une nouvelle
    // couperait les sessions du compte déjà lancées sur l'ancienne.
    const known = this.maskedSentinel(accountId)
    if (known && isSoleSentinel(home, known)) return { home, sentinel: known }
    const sentinel = known ?? newSentinel(CODEX_SENTINEL_PREFIX)
    writePrivateJson(join(home, 'auth.json'), maskedAuth(sentinel))
    return { home, sentinel }
  }

  /** Crée le home s'il manque, et y recopie ce qui vient de l'utilisateur. Rend son chemin. */
  ensure(accountId: string): string {
    const home = this.path(accountId)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    dropLinks(home)
    mirrorPersonal(userCodexHome(), home, MIRRORED)
    return home
  }

  /**
   * Amène dans `home` la dernière version du thread, prise dans `sources` : les homes des
   * autres comptes de l'utilisateur, et celui de la connexion du CLI.
   */
  bringThread(home: string, threadId: string, sources: string[]): void {
    bringNewest(home, sources, (root) => codexThreadFile(root, threadId))
  }

  /** Vrai quand le home porte une connexion, c'est-à-dire un `auth.json`. */
  connected(accountId: string): boolean {
    return existsSync(join(this.path(accountId), 'auth.json'))
  }
}
