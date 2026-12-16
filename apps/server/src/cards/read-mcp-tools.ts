import { sql } from 'drizzle-orm'
import { z } from 'zod4'
import type { Db } from '@solera/db'
import { globalVariant } from '../mcp/global.js'
import { defineTool, listedAs, projectScope, projectSession, toolText } from '../mcp/tools.js'
import { describeActivity, type Activity } from '../sessions/activity-text.js'
import { ago } from '../text.js'

/**
 * `list_cards` et `read_card`, servis par le serveur (ADR 0004) : mêmes noms, paramètres
 * et textes que l'ancien serveur MCP, sur des requêtes bornées.
 */

/**
 * Libellés des colonnes, en clair : rendre `review` tel quel obligerait le modèle à
 * deviner qu'il veut dire « à relire par un humain ».
 */
const COLUMN_LABELS: Record<string, string> = {
  todo: 'à faire',
  in_progress: 'en cours',
  review: 'à vérifier',
  done: 'terminé',
  abandoned: 'abandonné',
}

const columnLabel = (column: string) => COLUMN_LABELS[column] ?? column

/** Au-delà, le board pèse plus qu'il n'oriente. Annoncé quand il mord. */
const CARD_LIMIT = 40

/** Une description entière peut faire des pages ; le board n'en rend qu'un aperçu. */
const CARD_EXCERPT_CHARS = 160

/**
 * Plafond de chaque liste d'une carte (sessions, enfants, liens, notes) : bien au-delà
 * de ce qu'une carte porte, il garde la lecture bornée.
 */
const CARD_LIST_LIMIT = 200

/**
 * Une échéance, en clair et relativement à aujourd'hui : la date seule laisse l'agent
 * compter les jours, l'écart seul ne se recoupe avec rien.
 */
function dueDate(ts: number): string {
  const date = new Date(ts)
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const days = Math.round((ts - Date.now()) / 86_400_000)
  if (days < 0) return `${iso} (dépassée de ${-days} j)`
  if (days === 0) return `${iso} (aujourd'hui)`
  return `${iso} (dans ${days} j)`
}

interface CardState {
  column: string
  acceptedAt: number | null
  toClarifySince: number | null
}

/** La colonne, précisée par l'état qu'une carte peut avoir dans « à faire ». */
function cardState(card: CardState): string {
  const column = columnLabel(card.column)
  if (card.column !== 'todo') return column
  if (card.acceptedAt === null) return `${column}, non acceptée`
  if (card.toClarifySince) return `${column}, à préciser`
  return column
}

/** La carte que traite la conversation, s'il y en a une. */
function currentCardNumber(db: Db, conversationId: string): number | null {
  return (
    db.get<{ number: number }>(sql`
      SELECT c.number AS number FROM conversations AS v JOIN cards AS c ON c.id = v.card_id WHERE v.id = ${conversationId}`)?.number ?? null
  )
}

interface BoardRow extends CardState {
  number: number
  title: string
  description: string | null
  dueAt: number | null
  /** 0 ou 1 : la requête est en SQL brut. */
  pinned: number
  parentNumber: number | null
  parentTitle: string | null
  sessions: number
  children: number
}

/**
 * Le board, une ligne par carte. Les comptes viennent de sous-requêtes : joindre
 * `conversations` dupliquerait la carte autant de fois qu'elle a de sessions.
 */
function listCards(db: Db, projectId: string, column: string | null): BoardRow[] {
  return db.all<BoardRow>(sql`
    SELECT c.number AS number, c.title AS title, c.column AS "column", c.description AS description,
           c.due_at AS dueAt, c.accepted_at AS acceptedAt, c.to_clarify_since AS toClarifySince,
           c.pinned AS pinned, m.number AS parentNumber, m.title AS parentTitle,
           (SELECT COUNT(*) FROM conversations AS v WHERE v.card_id = c.id) AS sessions,
           (SELECT COUNT(*) FROM cards AS k WHERE k.parent_id = c.id) AS children
    FROM cards AS c
    LEFT JOIN cards AS m ON m.id = c.parent_id
    WHERE c.project_id = ${projectId}
      AND (${column} IS NULL OR c.column = ${column})
    ORDER BY CASE c.column WHEN 'todo' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'review' THEN 2 WHEN 'done' THEN 3 ELSE 4 END,
             c.pinned DESC, c.position
    LIMIT ${CARD_LIMIT + 1}`)
}

function renderCards(rows: BoardRow[], column: string | null, mine: number | null): string {
  const truncated = rows.length > CARD_LIMIT
  const shown = truncated ? rows.slice(0, CARD_LIMIT) : rows
  if (shown.length === 0) {
    return column
      ? `Aucune carte dans la colonne « ${columnLabel(column)} » de ce projet.`
      : "Ce projet n'a aucune carte, ce qui ne veut pas dire qu'il n'y a rien à faire : tout n'y est pas forcément décrit."
  }
  const lines = shown.map((row) => {
    const excerpt = (row.description ?? '').trim().replace(/\s+/g, ' ')
    const summary = excerpt ? `\n  ${excerpt.length > CARD_EXCERPT_CHARS ? `${excerpt.slice(0, CARD_EXCERPT_CHARS)}...` : excerpt}` : ''
    const sessions = row.sessions > 0 ? `, ${row.sessions} session(s)` : ''
    const self = row.number === mine ? ' <- celle de cette session' : ''
    const pinned = row.pinned ? ', épinglée' : ''
    const due = row.dueAt ? `, échéance ${dueDate(row.dueAt)}` : ''
    const parent = row.parentNumber ? `, enfant de #${row.parentNumber} « ${row.parentTitle} »` : ''
    const children = row.children > 0 ? `, ${row.children} enfant(s)` : ''
    return `- #${row.number} [${cardState(row)}] ${row.title}${pinned}${due}${parent}${children}${sessions}${self}${summary}`
  })
  const head = `${shown.length} carte(s)${column ? ` en « ${columnLabel(column)} »` : ''} :`
  const tail = truncated ? `\n\n${rows.length - CARD_LIMIT} carte(s) de plus ne sont pas rendues. Filtrer par colonne pour voir le reste.` : ''
  return `${head}\n${lines.join('\n')}${tail}`
}

export const listCardsTool = defineTool({
  name: 'list_cards',
  description:
    "Liste les cartes de ce projet, c'est-à-dire le travail à faire, en cours, à vérifier ou terminé. Une carte est un travail, distinct des sessions qui l'exécutent : elle leur survit et en porte plusieurs. Elle se découpe en cartes enfants, ses étapes, à n'importe quelle profondeur. Appelle cet outil avant d'ouvrir un sujet neuf, pour vérifier que ce qu'on te demande n'est pas déjà décrit dans une carte, et quand l'utilisateur cite une carte par son numéro (`#12`). Rend un résumé par carte — son échéance, sa parente, son nombre d'enfants et de sessions, et son état dans « à faire » (non acceptée, à préciser) compris —, pas les descriptions entières : utiliser read_card ensuite pour en lire une.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    // Annoncée fermée ; une valeur inconnue rend tout le board, comme avant le portage.
    column: listedAs(
      z.string().describe("Ne rendre que cette colonne. Omettre pour toutes les cartes, terminé et abandonné compris."),
      { type: 'string', enum: ['todo', 'in_progress', 'review', 'done', 'abandoned'] },
    ).optional(),
  }),
  handler: (args, ctx) => {
    const { projectId, conversationId } = projectScope(ctx)
    const column = args.column && COLUMN_LABELS[args.column] ? args.column : null
    const { db } = ctx.app
    return toolText(renderCards(listCards(db, projectId, column), column, currentCardNumber(db, conversationId)))
  },
})

interface Link {
  number: number
  title: string
  column: string
}

interface CardSession extends Activity {
  id: string
  title: string
  agent: string
  updatedAt: number
  worktree: string | null
}

interface CardNote {
  body: string
  createdAt: number
  conversationId: string | null
  conversationTitle: string | null
  agent: string | null
  userName: string | null
}

interface CardRow extends CardState {
  id: string
  number: number
  title: string
  description: string
  dueAt: number | null
  parentNumber: number | null
  parentTitle: string | null
  parentColumn: string | null
  parentDueAt: number | null
  issueUrl: string | null
  issueState: string | null
  /** La branche de la carte mère, et sa PR vers la branche par défaut. */
  branch: string | null
  branchPrNumber: number | null
  branchPrMergedAt: number | null
}

/** La PR d'une carte enfant, vers la branche de sa parente, et où en est sa revue. */
interface CardReview {
  prNumber: number
  branch: string
  base: string
  state: string
}

function readCard(db: Db, projectId: string, number: number) {
  const card = db.get<CardRow>(sql`
    SELECT c.id, c.number, c.title, c.column AS "column", c.description, c.due_at AS dueAt,
           c.accepted_at AS acceptedAt, c.to_clarify_since AS toClarifySince,
           m.number AS parentNumber, m.title AS parentTitle, m.column AS parentColumn, m.due_at AS parentDueAt,
           i.url AS issueUrl, i.state AS issueState,
           c.branch AS branch, c.branch_pr_number AS branchPrNumber, c.branch_pr_merged_at AS branchPrMergedAt
    FROM cards AS c
    LEFT JOIN cards AS m ON m.id = c.parent_id
    LEFT JOIN card_issues AS i ON i.card_id = c.id
    WHERE c.project_id = ${projectId} AND c.number = ${number}`)
  if (!card) return null
  const id = card.id
  const links = (query: ReturnType<typeof sql>) => db.all<Link>(sql`${query} LIMIT ${CARD_LIST_LIMIT}`)
  return {
    ...card,
    sessions: db.all<CardSession>(sql`
      SELECT v.id AS id, v.title AS title, v.agent AS agent, v.status AS status,
             v.background_count AS background, v.loop_count AS loops, v.updated_at AS updatedAt, w.name AS worktree
      FROM conversations AS v LEFT JOIN worktrees AS w ON w.id = v.worktree_id
      WHERE v.card_id = ${id} ORDER BY v.created_at LIMIT ${CARD_LIST_LIMIT}`),
    reviews: db.all<CardReview>(sql`
      SELECT pr_number AS prNumber, branch, base, state
      FROM card_reviews WHERE card_id = ${id} ORDER BY created_at LIMIT ${CARD_LIST_LIMIT}`),
    // Le nombre de sessions de chaque étape : c'est ce qui dit à la session mère si une
    // étape a déjà la sienne, ou si elle peut la faire elle-même (`cards/steps.ts`).
    children: db.all<Link & { sessions: number }>(sql`
      SELECT k.number AS number, k.title AS title, k.column AS "column",
             (SELECT COUNT(*) FROM conversations AS v WHERE v.card_id = k.id) AS sessions
      FROM cards AS k WHERE k.parent_id = ${id} ORDER BY k.number LIMIT ${CARD_LIST_LIMIT}`),
    references: links(sql`
      SELECT t.number AS number, t.title AS title, t.column AS "column"
      FROM card_refs AS r JOIN cards AS t ON t.id = r.target_id WHERE r.source_id = ${id} ORDER BY t.number`),
    referencedBy: links(sql`
      SELECT sc.number AS number, sc.title AS title, sc.column AS "column"
      FROM card_refs AS r JOIN cards AS sc ON sc.id = r.source_id WHERE r.target_id = ${id} ORDER BY sc.number`),
    // Les blocages vivent dans leur propre table : `card_refs` reste la citation dérivée du texte.
    blocks: links(sql`
      SELECT t.number AS number, t.title AS title, t.column AS "column"
      FROM card_blocks AS b JOIN cards AS t ON t.id = b.target_id WHERE b.source_id = ${id} ORDER BY t.number`),
    blockedBy: links(sql`
      SELECT sc.number AS number, sc.title AS title, sc.column AS "column"
      FROM card_blocks AS b JOIN cards AS sc ON sc.id = b.source_id WHERE b.target_id = ${id} ORDER BY sc.number`),
    // « Liée à » s'écrit une fois, et se lit des deux bouts (#109).
    related: links(sql`
      SELECT o.number AS number, o.title AS title, o.column AS "column"
      FROM card_relations AS r
      JOIN cards AS o ON o.id = CASE WHEN r.source_id = ${id} THEN r.target_id ELSE r.source_id END
      WHERE r.kind = 'related' AND (r.source_id = ${id} OR r.target_id = ${id}) ORDER BY o.number`),
    duplicateOf:
      db.get<Link>(sql`
        SELECT t.number AS number, t.title AS title, t.column AS "column"
        FROM card_relations AS r JOIN cards AS t ON t.id = r.target_id
        WHERE r.kind = 'duplicate_of' AND r.source_id = ${id}`) ?? null,
    duplicates: links(sql`
      SELECT sc.number AS number, sc.title AS title, sc.column AS "column"
      FROM card_relations AS r JOIN cards AS sc ON sc.id = r.source_id
      WHERE r.kind = 'duplicate_of' AND r.target_id = ${id} ORDER BY sc.number`),
    attachments: db.all<{ filename: string; mimeType: string; sizeBytes: number; path: string }>(sql`
      SELECT filename, mime_type AS mimeType, size_bytes AS sizeBytes, storage_path AS path
      FROM attachments WHERE card_id = ${id} ORDER BY created_at LIMIT ${CARD_LIST_LIMIT}`),
    notes: db.all<CardNote>(sql`
      SELECT n.body AS body, n.created_at AS createdAt, n.conversation_id AS conversationId,
             v.title AS conversationTitle, v.agent AS agent, u.display_name AS userName
      FROM card_notes AS n
      LEFT JOIN conversations AS v ON v.id = n.conversation_id
      LEFT JOIN users AS u ON u.id = n.user_id
      WHERE n.card_id = ${id} ORDER BY n.created_at LIMIT ${CARD_LIST_LIMIT}`),
  }
}

const REVIEW_STATE_WORDS: Record<string, string> = {
  reviewing: 'en revue',
  changes: "l'auteur corrige",
  approved: 'revue au vert',
  escalated: 'une personne tranche',
  closed: 'close',
  to_merge: 'au vert, à fusionner',
  merging: 'en cours de fusion',
  merged: 'fusionnée',
  merge_failed: 'fusion échouée',
}

type FullCard = NonNullable<ReturnType<typeof readCard>>

function renderCard(card: FullCard, conversationId: string): string {
  const parts = [`#${card.number} [${cardState(card)}] ${card.title}`]

  // L'échéance, la parente et les enfants avant la description : pour quand et dans quel
  // ensemble avant ce qu'il y a à faire.
  const head: string[] = []
  if (card.acceptedAt === null) {
    head.push(
      "Carte venue de l'extérieur, pas encore acceptée : elle attend qu'une personne l'accepte, la rattache ou la refuse, et ne lance pas de session.",
    )
  }
  if (card.issueUrl) {
    head.push(
      `Venue de l'issue ${card.issueUrl} (${card.issueState === 'closed' ? 'fermée' : 'ouverte'}). Solera en suit l'état : terminer ou abandonner la carte ferme l'issue, la rouvrir la rouvre. Pour la discussion, commenter ou étiqueter, passe par le serveur MCP de l'outil s'il t'est branché.`,
    )
  }
  if (card.toClarifySince) head.push(`À préciser depuis ${ago(card.toClarifySince)} : des questions attendent une réponse avant le code.`)
  if (card.children.length > 0) head.push('Carte mère : ses enfants livrent dans sa branche, et sa colonne se déduit de la leur.')
  if (card.dueAt) head.push(`Échéance : ${dueDate(card.dueAt)}.`)
  if (card.parentNumber) {
    const when = card.parentDueAt ? `, pour le ${dueDate(card.parentDueAt)}` : ''
    head.push(`Parente : #${card.parentNumber} « ${card.parentTitle} » [${columnLabel(card.parentColumn ?? '')}]${when}.`)
  }
  if (card.children.length > 0) {
    // La colonne d'une parente suit ses enfants : le dire évite qu'un agent la déplace à la main.
    head.push(
      `Enfants (la colonne de cette carte se déduit de la leur) :\n${card.children
        .map((child) => `- #${child.number} [${columnLabel(child.column)}] ${child.title}${child.sessions > 0 ? `, ${child.sessions} session(s)` : ''}`)
        .join('\n')}`,
    )
  }
  if (head.length > 0) parts.push(head.join('\n'))

  parts.push(card.description.trim() || '(aucune description)')
  if (card.attachments.length) {
    parts.push(
      'Pièces jointes — fichiers locaux consultables avec tes outils de lecture :\n' +
        card.attachments.map((file) => JSON.stringify(file)).join('\n'),
    )
  }

  if (card.sessions.length > 0) {
    const lines = card.sessions.map((session) => {
      const where = session.worktree ? `worktree ${session.worktree}` : 'racine du projet'
      const self = session.id === conversationId ? ' <- celle-ci' : ''
      return `- ${session.agent} | ${describeActivity(session)} | ${where} | ${ago(session.updatedAt)}${self}\n  ${session.title}`
    })
    parts.push(`${card.sessions.length} session(s) sur cette carte :\n${lines.join('\n')}`)
  } else {
    parts.push("Aucune session n'a encore travaillé sur cette carte.")
  }

  const branch: string[] = []
  if (card.branch) {
    const pr =
      card.branchPrNumber === null
        ? 'pas encore de PR'
        : `PR #${card.branchPrNumber} ${card.branchPrMergedAt === null ? 'ouverte' : 'fusionnée'}`
    branch.push(`Branche de cette carte mère : ${card.branch}, ${pr}.`)
  }
  for (const review of card.reviews) {
    branch.push(`PR #${review.prNumber} : ${review.branch} vers ${review.base}, ${REVIEW_STATE_WORDS[review.state] ?? review.state}.`)
  }
  if (branch.length > 0) parts.push(branch.join('\n'))

  if (card.notes.length > 0) {
    const lines = card.notes.map((note) => {
      const who = note.userName
        ? note.userName
        : note.conversationId === conversationId
          ? 'cette session'
          : `session ${note.agent ?? '?'}${note.conversationTitle ? ` « ${note.conversationTitle} »` : ''}`
      return `[${who}, ${ago(note.createdAt)}]\n${note.body}`
    })
    parts.push(`${card.notes.length} note(s) laissée(s) sur cette carte :\n\n${lines.join('\n\n')}`)
  }

  const link = (rows: Link[]) => rows.map((row) => `- #${row.number} [${columnLabel(row.column)}] ${row.title}`).join('\n')
  if (card.blockedBy.length > 0) parts.push(`Bloquée par — à ne pas ouvrir avant que celles-ci avancent :\n${link(card.blockedBy)}`)
  if (card.blocks.length > 0) parts.push(`Bloque :\n${link(card.blocks)}`)
  if (card.duplicateOf) parts.push(`Doublon de :\n${link([card.duplicateOf])}`)
  if (card.duplicates.length > 0) parts.push(`Doublons de celle-ci :\n${link(card.duplicates)}`)
  if (card.related.length > 0) parts.push(`Liée à :\n${link(card.related)}`)
  if (card.references.length > 0) parts.push(`Cette carte cite :\n${link(card.references)}`)
  if (card.referencedBy.length > 0) parts.push(`Citée par :\n${link(card.referencedBy)}`)
  return parts.join('\n\n')
}

export const readCardTool = defineTool({
  name: 'read_card',
  description:
    "Lit une carte de ce projet en entier : sa description, son échéance, sa carte parente et ses enfants, ses pièces jointes avec leurs chemins locaux, la colonne où elle est posée, les sessions qui l'ont déjà traitée avec leur worktree et leur branche, l'état de sa PR et de sa revue, les cartes qui la bloquent ou qu'elle bloque, celles qui lui sont liées ou en sont des doublons, et celles qui la citent. Appelle cet outil quand une carte t'est assignée ou citée, avant de commencer : la description dit ce qui est attendu, les sessions passées disent ce qui a déjà été tenté, et une carte bloquée par une autre ne s'ouvre pas avant elle. Sur ta propre carte, tu ranges et complètes la description seul (`write_cards` (type `update`)), et tu ranges jusqu'à « terminé » ses étapes qui n'ont pas de session à elles ; sur n'importe quelle carte, tu poses les liens « liée à » et « doublon de » (`write_cards` (type `relate`)). L'échéance, la parente, les blocages et la colonne d'une carte existante sont, eux, le choix d'une personne : `write_cards` (type `update`) en dépose la demande, qu'un clic tranche.",
  family: 'soleraMcp',
  offered: projectSession,
  schema: z.object({
    // Un nombre quelconque passe, refusé par le handler avec ses mots s'il n'est pas entier.
    number: listedAs(z.number().describe("Numéro de la carte, tel qu'il s'écrit après le `#`."), { type: 'integer' }),
  }),
  handler: (args, ctx) => {
    if (!Number.isInteger(args.number)) return toolText('Le paramètre `number` est requis, et doit être un entier.', true)
    const { projectId, conversationId } = projectScope(ctx)
    const card = readCard(ctx.app.db, projectId, args.number)
    if (!card) return toolText(`Aucune carte #${args.number} dans ce projet. Appeler list_cards pour voir celles qui existent.`, true)
    return toolText(renderCard(card, conversationId))
  },
})

export const CARD_READ_TOOLS = [listCardsTool, readCardTool]

export const listCardsGlobalTool = globalVariant(listCardsTool, { project: 'required' })
export const readCardGlobalTool = globalVariant(readCardTool, { project: 'required' })
