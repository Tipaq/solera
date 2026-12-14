import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { mcpSessionTokens, type Db } from '@solera/db'
import type { McpSessionScope } from './mcp-builtin.js'

/**
 * Les jetons qui ouvrent le serveur MCP de Solera à une session, et à elle seule.
 *
 * Le CLI d'une session ne lance plus le serveur MCP : il le joint par HTTP, sous
 * `/api/v1/mcp`, avec ce jeton en Bearer. C'est le serveur de Solera qui répond, avec
 * la portée que le jeton désigne, relue à chaque requête. L'agent ne voit donc ni la
 * base ni le chemin qui y mène, qu'il tourne sur l'hôte, confiné ou dans un conteneur
 * (ADR 0001).
 *
 * En mémoire, et en base quand le serveur en donne une : un runner qui tourne dans un
 * hôte de runner survit au serveur (ADR 0006), et son CLI garde le jeton qu'il a reçu.
 * La base n'en garde que l'empreinte : le secret ne quitte la mémoire que vers le CLI.
 */

/** Distinct de `solera_pat_` : les deux familles ne se confondent ni à l'œil ni au code. */
export const MCP_SESSION_TOKEN_PREFIX = 'solera_mcp_'

export interface McpSessionGrant {
  /** Identifiant non secret, que le SDK MCP reçoit comme `clientId`. */
  id: string
  conversationId: string
  scope: McpSessionScope
}

export class McpSessionTokens {
  private readonly bySecret = new Map<string, McpSessionGrant>()
  /** Par conversation, le secret de chaque portée émise : la clé est la portée sérialisée. */
  private readonly byConversation = new Map<string, Map<string, string>>()

  /** `db` : les jetons survivent au serveur, voir plus haut. */
  constructor(private readonly db?: Db) {}

  /**
   * Le jeton d'une portée, le même tant qu'elle ne change pas.
   *
   * Les runners comparent les serveurs résolus pour décider d'une relance ou d'un
   * `setMcpServers` : un jeton neuf à chaque résolution les ferait repartir sans raison.
   * Une portée qui change en reçoit un autre, et le précédent reste valable jusqu'à la
   * révocation, le temps que le CLI qui le tient soit relancé.
   */
  issue(conversationId: string, scope: McpSessionScope): string {
    const key = JSON.stringify(scope)
    let issued = this.byConversation.get(conversationId)
    const known = issued?.get(key)
    if (known) return known

    const secret = `${MCP_SESSION_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
    const grant = { id: randomUUID(), conversationId, scope }
    this.bySecret.set(secret, grant)
    this.db
      ?.insert(mcpSessionTokens)
      .values({ secretHash: hashSecret(secret), id: grant.id, conversationId, scope: key, attached: true, createdAt: Date.now() })
      .run()
    if (!issued) {
      issued = new Map()
      this.byConversation.set(conversationId, issued)
    }
    issued.set(key, secret)
    return secret
  }

  resolve(secret: string): McpSessionGrant | null {
    if (!secret.startsWith(MCP_SESSION_TOKEN_PREFIX)) return null
    const known = this.bySecret.get(secret)
    if (known || !this.db) return known ?? null
    // Émis par le serveur précédent, pour un CLI qui lui a survécu.
    const row = this.db.select().from(mcpSessionTokens).where(eq(mcpSessionTokens.secretHash, hashSecret(secret))).get()
    if (!row) return null
    const grant: McpSessionGrant = { id: row.id, conversationId: row.conversationId, scope: JSON.parse(row.scope) as McpSessionScope }
    this.bySecret.set(secret, grant)
    if (row.attached) {
      let issued = this.byConversation.get(row.conversationId)
      if (!issued) {
        issued = new Map()
        this.byConversation.set(row.conversationId, issued)
      }
      issued.set(row.scope, secret)
    }
    return grant
  }

  /** Révoque tout de suite les jetons de la conversation. */
  revoke(conversationId: string): void {
    this.detach(conversationId)()
  }

  /**
   * Détache les jetons de la conversation et rend de quoi les révoquer plus tard.
   *
   * En deux temps pour l'arrêt d'un runner : ses jetons doivent rester valables tant
   * que son CLI finit de s'arrêter, mais un runner relancé entre-temps pour la même
   * conversation ne doit pas les reprendre, sans quoi leur révocation le couperait.
   * Détachés, ils ne sont plus rendus par `issue`, qui en frappe de neufs.
   */
  detach(conversationId: string): () => void {
    const issued = this.byConversation.get(conversationId)
    this.byConversation.delete(conversationId)
    const secrets = [...(issued?.values() ?? [])]
    // En base, tous ceux de la conversation, y compris ceux d'un serveur précédent que
    // personne n'a encore présentés à celui-ci.
    const db = this.db
    const detached = db
      ?.select({ secretHash: mcpSessionTokens.secretHash })
      .from(mcpSessionTokens)
      .where(and(eq(mcpSessionTokens.conversationId, conversationId), eq(mcpSessionTokens.attached, true)))
      .all()
      .map((row) => row.secretHash)
    if (db && detached && detached.length > 0) {
      db.update(mcpSessionTokens).set({ attached: false }).where(inArray(mcpSessionTokens.secretHash, detached)).run()
    }
    return () => {
      for (const secret of secrets) this.bySecret.delete(secret)
      if (db && detached && detached.length > 0) {
        db.delete(mcpSessionTokens).where(inArray(mcpSessionTokens.secretHash, detached)).run()
      }
      // Ceux d'un serveur précédent que ce process a relus entre-temps.
      for (const [secret, grant] of this.bySecret) {
        if (grant.conversationId === conversationId && detached?.includes(hashSecret(secret))) this.bySecret.delete(secret)
      }
    }
  }

  /**
   * Au démarrage : efface les jetons des conversations qu'aucun hôte de runner ne porte
   * plus. Leurs CLI sont morts avec le serveur précédent.
   */
  purgeExcept(conversationIds: string[]): void {
    if (!this.db) return
    const kept = new Set(conversationIds)
    const rows = this.db.select({ secretHash: mcpSessionTokens.secretHash, conversationId: mcpSessionTokens.conversationId }).from(mcpSessionTokens).all()
    const gone = rows.filter((row) => !kept.has(row.conversationId)).map((row) => row.secretHash)
    if (gone.length > 0) this.db.delete(mcpSessionTokens).where(inArray(mcpSessionTokens.secretHash, gone)).run()
  }
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}
