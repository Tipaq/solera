import { randomUUID } from 'node:crypto'
import { and, eq, max } from 'drizzle-orm'
import { appSettings, cards, writeTransaction, type CardRow, type Db, type Tx } from '@solera/db'
import { CARD_CLOSED_COLUMNS, type CardColumn } from '@solera/protocol'
import { writeCardReferences } from './create.js'
import { addCardNote } from './notes.js'

const MARKER = 'subtasks_to_cards'

/** Une puce de liste portant une case, à la façon de GitHub. */
const CASE_LINE = /^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+(.*)$/

/** Ouverture ou fermeture d'un bloc de code clôturé. */
const CODE_FENCE = /^\s*(?:```|~~~)/

/** Une case promue (#71) s'ouvrait sur la référence de sa carte : `- [ ] #12 libellé`. */
const PROMOTED_LABEL = /^#(\d+)(?!\w)/

/** Le titre de la section où les agents ajoutaient leurs cases. */
const SUBTASKS_HEADING = '## Sous-tâches'

/** Un titre de premier ou de second niveau, qui ferme la section en cours. */
const SECTION_BREAK = /^#{1,2}\s/

const TITLE_MAX = 200

/** La profondeur au-delà de laquelle on cesse de remonter les parentes. */
const MAX_DEPTH = 50

interface CaseLine {
  line: number
  checked: boolean
  label: string
}

/** Les cases d'une description, blocs de code sautés comme le faisait le rendu. */
export function caseLines(lines: readonly string[]): CaseLine[] {
  const found: CaseLine[] = []
  let inCode = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (CODE_FENCE.test(line)) {
      inCode = !inCode
      continue
    }
    if (inCode) continue
    const match = CASE_LINE.exec(line)
    if (match) found.push({ line: i, checked: match[1] !== ' ', label: (match[2] ?? '').replace(/\s+/g, ' ').trim() })
  }
  return found
}

/**
 * La description sans ses cases : chaque ligne retirée, ou réécrite quand `replace` en
 * donne le texte ; les blancs doublés par un retrait fondus en un ; la section
 * `## Sous-tâches` retirée si elle n'a plus rien.
 */
export function withoutCases(text: string, cases: readonly CaseLine[], replace: ReadonlyMap<number, string> = new Map()): string {
  const lines = text.split('\n')
  const removed = new Set(cases.map((entry) => entry.line))
  const kept: string[] = []
  let dropped = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const replacement = replace.get(i)
    if (replacement !== undefined) {
      kept.push(replacement)
      dropped = false
      continue
    }
    if (removed.has(i)) {
      dropped = true
      continue
    }
    if (dropped && line.trim() === '' && (kept.length === 0 || kept[kept.length - 1]?.trim() === '')) continue
    kept.push(line)
    if (line.trim() !== '') dropped = false
  }

  // La section vidée part avec son titre : de son titre au titre suivant, rien que du blanc.
  const start = kept.findIndex((line) => line.trim() === SUBTASKS_HEADING)
  if (start !== -1) {
    let end = start + 1
    while (end < kept.length && !SECTION_BREAK.test(kept[end] ?? '') && (kept[end] ?? '').trim() === '') end += 1
    if (end === kept.length || SECTION_BREAK.test(kept[end] ?? '')) kept.splice(start, end - start)
  }
  return kept.join('\n').trim()
}

/** Un libellé de case fait le titre de sa sous-carte ; trop long, le titre est coupé et le libellé passe en description. */
function titleOf(label: string): { title: string; description: string } {
  if (label.length <= TITLE_MAX) return { title: label, description: '' }
  return { title: `${label.slice(0, TITLE_MAX - 1).trimEnd()}…`, description: label }
}

/** Vrai si `candidateId` est la carte elle-même ou l'une de ses ancêtres : la rattacher ferait une boucle. */
function isSelfOrAncestor(tx: Tx, card: Pick<CardRow, 'id' | 'parentId'>, candidateId: string): boolean {
  if (candidateId === card.id) return true
  let cursor = card.parentId
  for (let depth = 0; cursor && depth <= MAX_DEPTH; depth += 1) {
    if (cursor === candidateId) return true
    cursor = tx.select({ parentId: cards.parentId }).from(cards).where(eq(cards.id, cursor)).get()?.parentId ?? null
  }
  return false
}

export interface SubtaskMigrationReport {
  /** Cartes dont la description portait des cases. */
  cards: number
  /** Sous-cartes nées d'une case. */
  created: number
  /** Cartes promues rattachées à leur carte d'origine. */
  attached: number
  /** Cases promues laissées en puce : la carte a disparu, ou vit déjà ailleurs. */
  kept: number
  /** Cartes terminées ou abandonnées dont les cases restent telles quelles. */
  skipped: number
  /** Cartes dont la migration a levé : laissées intactes, retentées au démarrage suivant. */
  failed: { cardId: string; error: string }[]
}

function hasCases(card: Pick<CardRow, 'description'>): boolean {
  return caseLines(card.description.split('\n')).length > 0
}

/** Les cartes dont les cases migrent : les seules ouvertes (#475). */
function migrates(card: Pick<CardRow, 'column' | 'description'>): boolean {
  return !CARD_CLOSED_COLUMNS.includes(card.column) && hasCases(card)
}

/**
 * Les sous-tâches en cases `- [ ]` deviennent des sous-cartes (#450).
 *
 * Une étape d'une carte est désormais une carte enfant : la case cochée devient une
 * sous-carte terminée, la case vide une sous-carte à faire, et la case déjà promue
 * (`- [ ] #N`) rattache #N à la carte d'où elle venait. Les lignes quittent la
 * description, et la section `## Sous-tâches` avec elles si elle est vide.
 *
 * Seules les cartes ouvertes migrent (#475) : une carte terminée ou abandonnée garde ses
 * cases telles quelles, sans sous-carte ni note, et le rapport la compte en `skipped`.
 *
 * Une carte promue naissait sœur de son origine (#71) : on ne la rattache que si elle
 * est encore sans parente ou sous celle de son origine. Rangée ailleurs depuis, elle y
 * reste, comme celle qui a disparu ou qui est une ancêtre de l'origine : la ligne reste
 * alors en simple puce, pour ne rien perdre, et la note de la mère le dit.
 *
 * La colonne de la carte mère ne bouge pas : la migration n'est le geste de personne, et
 * une carte en relecture ne doit pas revenir « à faire » parce que ses étapes ont changé
 * de forme. Une note sur la carte mère dit ce qui s'est passé.
 *
 * Une fois, marquée dans `app_settings` : une case écrite à la main après la migration
 * reste du markdown. Une carte par transaction, références `#12` comprises ; un arrêt au
 * milieu reprend au démarrage suivant sans doublon, puisqu'une carte migrée n'a plus de
 * cases.
 *
 * Elle ne doit jamais empêcher le serveur de démarrer : une carte qui lève est annulée
 * (sa transaction), comptée dans `failed`, et les autres continuent. Le repère n'est
 * alors pas posé, pour que la carte soit retentée au démarrage suivant.
 */
export function migrateSubtasksToCards(db: Db): SubtaskMigrationReport | null {
  const done = db.select().from(appSettings).where(eq(appSettings.key, MARKER)).get()
  if (done) return null

  const report: SubtaskMigrationReport = { cards: 0, created: 0, attached: 0, kept: 0, skipped: 0, failed: [] }
  const candidates = db.select({ id: cards.id, column: cards.column, description: cards.description }).from(cards).all()
  for (const candidate of candidates) {
    if (!migrates(candidate)) {
      if (hasCases(candidate)) report.skipped += 1
      continue
    }
    let touched: ReturnType<typeof migrateCard>
    try {
      touched = migrateCard(db, candidate.id)
    } catch (error) {
      report.failed.push({ cardId: candidate.id, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (!touched) continue
    report.cards += 1
    report.created += touched.created
    report.attached += touched.attached
    report.kept += touched.kept
  }

  if (report.failed.length === 0) {
    db.insert(appSettings)
      .values({ key: MARKER, value: JSON.stringify(report), updatedAt: Date.now() })
      .onConflictDoNothing()
      .run()
  }
  return report
}

function migrateCard(db: Db, cardId: string): { created: number; attached: number; kept: number } | null {
  return writeTransaction(db, (tx) => {
    const card = tx.select().from(cards).where(eq(cards.id, cardId)).get()
    if (!card || !migrates(card)) return null
    const cases = caseLines(card.description.split('\n'))

    const now = Date.now()
    const created: CardRow[] = []
    const attached: number[] = []
    const elsewhere: number[] = []
    const kept = new Map<number, string>()

    for (const entry of cases) {
      const promoted = PROMOTED_LABEL.exec(entry.label)
      if (promoted) {
        const number = Number(promoted[1])
        const target = tx
          .select({ id: cards.id, parentId: cards.parentId })
          .from(cards)
          .where(and(eq(cards.projectId, card.projectId), eq(cards.number, number)))
          .get()
        const free = target && (target.parentId === null || target.parentId === card.id || target.parentId === card.parentId)
        if (target && free && !isSelfOrAncestor(tx, card, target.id)) {
          if (target.parentId !== card.id) tx.update(cards).set({ parentId: card.id, updatedAt: now }).where(eq(cards.id, target.id)).run()
          attached.push(number)
        } else {
          kept.set(entry.line, `- ${entry.label}`)
          elsewhere.push(number)
        }
        continue
      }
      if (!entry.label) continue

      const column: CardColumn = entry.checked ? 'done' : 'todo'
      const [highest] = tx.select({ number: max(cards.number) }).from(cards).where(eq(cards.projectId, card.projectId)).all()
      const [last] = tx
        .select({ position: max(cards.position) })
        .from(cards)
        .where(and(eq(cards.projectId, card.projectId), eq(cards.column, column)))
        .all()
      const row: CardRow = {
        id: randomUUID(),
        projectId: card.projectId,
        number: (highest?.number ?? 0) + 1,
        ...titleOf(entry.label),
        column,
        position: (last?.position ?? 0) + 1,
        dueAt: null,
        parentId: card.id,
        acceptedAt: now,
        toClarifySince: null,
        pinned: false,
        branch: null,
        branchPrNumber: null,
        branchPrUrl: null,
        branchPrMergedAt: null,
        branchPrClosedAt: null,
        branchPrBase: null,
        createdBy: card.createdBy,
        createdAt: now,
        updatedAt: now,
      }
      tx.insert(cards).values(row).run()
      created.push(row)
    }

    const description = withoutCases(card.description, cases, kept)
    tx.update(cards).set({ description, updatedAt: now }).where(eq(cards.id, card.id)).run()
    writeCardReferences(tx, card, description)
    for (const row of created) if (row.description) writeCardReferences(tx, row, row.description)

    const parts = [
      created.length > 0 ? `${created.length} case(s) devenue(s) sous-carte(s) : ${created.map((row) => `#${row.number}`).join(', ')}` : null,
      attached.length > 0 ? `carte(s) promue(s) rattachée(s) ici : ${attached.map((number) => `#${number}`).join(', ')}` : null,
      elsewhere.length > 0
        ? `laissée(s) en puce, carte disparue ou rangée ailleurs : ${elsewhere.map((number) => `#${number}`).join(', ')}`
        : null,
    ].filter((part): part is string => part !== null)
    if (parts.length > 0) {
      addCardNote(tx, { cardId: card.id, body: `Les sous-tâches en cases deviennent des sous-cartes (#450) : ${parts.join(' ; ')}.`, at: now })
    }

    return { created: created.length, attached: attached.length, kept: elsewhere.length }
  })
}
