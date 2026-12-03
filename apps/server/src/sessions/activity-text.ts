import { sql } from 'drizzle-orm'

/**
 * Ce qu'une conversation fait, dit à un agent : les libellés que les outils MCP de
 * lecture et de messagerie partagent (ADR 0004).
 */

export const STATUS_LABELS: Record<string, string> = {
  running: 'en cours',
  idle: 'au repos',
  awaiting_input: 'attend une réponse',
  interrupted: 'interrompue',
  error: 'en erreur',
}

export const statusLabel = (status: string) => STATUS_LABELS[status] ?? status

export interface Activity {
  status: string
  background: number
  loops: number
}

/**
 * Une conversation travaille si un tour est en cours, ou si un travail détaché continue
 * après lui. Les deux compteurs sont remis à zéro au démarrage du serveur : une valeur
 * non nulle décrit bien un process vivant.
 */
export const isWorking = (row: Activity) => row.status === 'running' || row.background > 0 || row.loops > 0

/** La même règle en SQL, sur une table `conversations` aliasée `c`. */
export const WORKING_SQL = sql.raw(`(c.status = 'running' OR c.background_count > 0 OR c.loop_count > 0)`)

/** Ce que fait une conversation, statut et travail détaché réunis en une clause. */
export function describeActivity(row: Activity): string {
  const parts = [statusLabel(row.status)]
  if (row.background > 0) parts.push(`${row.background} travail(aux) de fond`)
  if (row.loops > 0) parts.push(`${row.loops} boucle(s)`)
  return parts.join(', ')
}
