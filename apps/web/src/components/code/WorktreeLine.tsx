import { FolderGit2, GitBranch, TriangleAlert } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Badge, cx } from '@solera/ui'
import { BEHIND_ALERT, type TreeRow } from '../../lib/code-model'
import { formatAge, formatBytes } from '../../lib/format'
import { useLocale, useTranslate } from '../../lib/i18n'
import { isHeavy } from '../../lib/tree-actions'
import { AgentIcon } from '../AgentIcon'
import { ProjectPip, type PipProject } from '../places/ProjectPip'
import { PrBadge } from '../project/PrBadge'
import { CardRef } from './CardRef'
import { DriftSigns } from './DriftSigns'
import { MilestoneChip } from './MilestoneChip'
import { SessionStack } from './SessionStack'
import { REASON_TONE, VerdictDot, verdictReason } from './VerdictDot'

/*
 * La ligne d'un worktree, la seule (#384) : le point de son verdict, son nom, pourquoi il
 * est là et sa carte, puis ses faits — sessions, PR, avance sur la base, non commité,
 * taille, dernier usage. Deux densités :
 *
 * - `full`, les tableaux et le couloir : tous les faits, en colonnes (`grid`) au-delà de
 *   `md`, en rangée sous le nom au téléphone et dans un couloir (`stacked`) ;
 * - `compact`, les listes — l'index de Travail, le graphe et le code en cours de
 *   l'Aperçu : le nom et la raison, puis les agents, la PR et la dérive en signes, que
 *   la ligne tait quand elle a moins de 20 rem (l'index).
 *
 * Toute la ligne ouvre l'arbre, par un lien ou un bouton étiré sur son nom. En `full`
 * dans un projet, la carte, les sessions et la PR restent des liens à part, posés
 * au-dessus ; ailleurs, la ligne est le seul lien.
 */

/** Ce qui se pose au-dessus du lien étiré de la ligne : il reste un geste à part. */
const ABOVE = 'relative z-[1]'

/**
 * Les colonnes de la densité `full`, au-delà de `md` : le nom, puis sessions, PR, base,
 * disque, dernier usage et gestes. `portfolio` ajoute la colonne Projet en tête.
 */
export const WORKTREE_GRID = {
  project: 'md:grid md:grid-cols-[minmax(0,1fr)_9rem_8rem_5.5rem_5rem_5.5rem_2.5rem] md:items-center md:gap-x-4',
  portfolio: 'md:grid md:grid-cols-[10rem_minmax(0,1fr)_9rem_8rem_5.5rem_5rem_5.5rem_2.5rem] md:items-center md:gap-x-4',
} as const

/** Ce qui ouvre l'arbre : une adresse, ou un geste (le tiroir, un filtre, un dépli). */
export type WorktreeOpen =
  | { to: string }
  | {
      onClick: () => void
      title?: string
      /** L'index : l'arbre choisi. */
      current?: boolean
      /** Le graphe : la ligne dépliée, et ce qu'elle déplie. */
      expanded?: boolean
      controls?: string
    }

/** Les en-têtes des colonnes de la densité `full`, sur la même grille que ses lignes. */
export function WorktreeLineHeader({ project = false, className }: { project?: boolean; className?: string }) {
  const t = useTranslate()
  return (
    <div
      aria-hidden
      className={cx(
        'hidden border-b border-line pb-2 text-meta font-medium tracking-wide text-ink-faint uppercase',
        project ? WORKTREE_GRID.portfolio : WORKTREE_GRID.project,
        className,
      )}
    >
      {project ? <span>{t('portfolio.toolbar.project')}</span> : null}
      <span>{t('travail.table.branch')}</span>
      <span>{t('travail.table.sessions')}</span>
      <span>{t('travail.table.pr')}</span>
      <span className="text-right">{t('travail.table.base')}</span>
      <span className="text-right">{t('travail.table.disk')}</span>
      <span className="text-right">{t('travail.table.seen')}</span>
      <span />
    </div>
  )
}

export function WorktreeLine({
  tree,
  density,
  open,
  projectId,
  project,
  layout = 'grid',
  lead,
  status,
  badges,
  end,
  className,
}: {
  tree: TreeRow
  density: 'full' | 'compact'
  open: WorktreeOpen
  /** Le projet de l'arbre : en `full`, sa carte et ses sessions deviennent des liens. */
  projectId?: string
  /** Le projet nommé sur la ligne, quand elle en mêle plusieurs (portefeuille). */
  project?: PipProject
  /** `full` : en colonnes au-delà de `md` (`grid`), ou les faits toujours sous le nom (`stacked`). */
  layout?: 'grid' | 'stacked'
  /** À la place du point de verdict : le rameau du graphe. */
  lead?: ReactNode
  /** À la place de la raison : l'état que le graphe dit, à sa couleur. */
  status?: ReactNode
  /** À côté du nom : le service qui y tourne. */
  badges?: ReactNode
  /** Au bout, au-dessus du lien étiré : les gestes. */
  end?: ReactNode
  className?: string
}) {
  const t = useTranslate()
  const reasonId = useId()
  const name = tree.branch ?? tree.name
  const compact = density === 'compact'
  // Les liens de la ligne : seulement dans un projet, et quand la ligne n'en est pas un.
  // La carte l'est aux deux densités ; sessions et PR en pleine seulement (le graphe les
  // donne dans sa ligne dépliée).
  const cardLinked = projectId !== undefined && 'onClick' in open
  const linked = !compact && cardLinked
  const grid = !compact && layout === 'grid'

  const action = cx(
    'min-w-0 truncate text-left font-mono outline-none',
    'after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent',
    compact ? 'text-sm' : 'text-code',
    tree.root ? 'font-semibold text-ink' : 'font-medium text-ink',
  )
  const opener =
    'to' in open ? (
      <Link to={open.to} title={name} aria-describedby={reasonId} className={action}>
        {name}
      </Link>
    ) : (
      <button
        type="button"
        onClick={open.onClick}
        title={open.title ?? name}
        aria-current={open.current ? 'true' : undefined}
        aria-expanded={open.expanded}
        aria-controls={open.controls}
        aria-describedby={reasonId}
        className={action}
      >
        {name}
      </button>
    )

  const reason = status ?? <span className={REASON_TONE[tree.verdict]}>{verdictReason(t, tree.reason)}</span>
  const card = tree.card ? (
    cardLinked && projectId ? (
      <CardRef projectId={projectId} card={tree.card} />
    ) : (
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-ink-faint">
        <span className="min-w-0 truncate">{t('code.line.card', { number: tree.card.number, title: tree.card.title })}</span>
        {tree.card.milestone && !compact ? <MilestoneChip milestone={tree.card.milestone} /> : null}
      </span>
    )
  ) : null

  const identity = (
    <div className={cx('flex min-w-0 gap-2.5', lead ? 'items-center' : 'items-start')}>
      {lead ?? <VerdictDot verdict={tree.verdict} className="mt-1.5" />}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          {compact ? null : tree.root ? (
            <FolderGit2 size={13} aria-hidden className="shrink-0 text-ink-faint" />
          ) : (
            <GitBranch size={13} aria-hidden className="shrink-0 text-ink-faint" />
          )}
          {opener}
          {tree.external ? (
            <span className="shrink-0">
              <Badge>{t('travail.table.external')}</Badge>
            </span>
          ) : null}
          {tree.conflicts ? (
            <span className="shrink-0">
              <Badge tone="critical" icon={<TriangleAlert size={11} />}>
                {t('code.drift.conflict')}
              </Badge>
            </span>
          ) : null}
          {badges ? <span className={cx(ABOVE, 'shrink-0')}>{badges}</span> : null}
        </div>
        {compact ? (
          // En compact, la carte suit la raison sur la même ligne.
          <span className="flex min-w-0 items-center gap-1 text-xs">
            <span id={reasonId} className="min-w-0 shrink truncate">
              {reason}
            </span>
            {card ? (
              <>
                <span aria-hidden className="shrink-0 text-ink-faint">
                  ·
                </span>
                <span className={cx(cardLinked && ABOVE, 'min-w-0 shrink-[2]')}>{card}</span>
              </>
            ) : null}
          </span>
        ) : (
          <>
            <span id={reasonId} className="min-w-0 truncate text-xs">
              {reason}
            </span>
            {card ? <span className={cx(linked && ABOVE, 'min-w-0')}>{card}</span> : null}
          </>
        )}
      </div>
    </div>
  )

  if (compact) {
    return (
      // `@container` : sous 20 rem (l'index de Travail), les faits se taisent, le nom et la raison gardent la place.
      <div className={cx('@container relative flex min-w-0 items-center gap-3', className)}>
        {/* Le projet en colonne quand la ligne a la place (32 rem), au-dessus du nom sinon. */}
        {project ? (
          <span className="hidden w-36 shrink-0 @lg:block">
            <ProjectPip project={project} plain />
          </span>
        ) : null}
        <div className="min-w-0 flex-1">
          {project ? (
            <span className="mb-0.5 block @lg:hidden">
              <ProjectPip project={project} plain />
            </span>
          ) : null}
          {identity}
        </div>
        <span className="hidden shrink-0 items-center gap-2 text-xs text-ink-faint @xs:flex">
          <Agents sessions={tree.sessions} />
          {/* Le numéro seul, sans lien : la ligne en est déjà un. */}
          {tree.pr ? <PrBadge pr={tree.pr} compact /> : null}
          <DriftSigns ahead={tree.root ? 0 : tree.ahead} behind={tree.root ? 0 : tree.behind} dirty={tree.uncommitted} alert={BEHIND_ALERT.line} />
        </span>
        {end ? <span className={cx(ABOVE, 'shrink-0')}>{end}</span> : null}
      </div>
    )
  }

  // Une cellule vide garde sa place dans la grille, pas dans la rangée sous le nom.
  const cell = (shown: boolean) => (shown ? 'flex' : grid ? 'hidden md:flex' : 'hidden')
  return (
    <div className={cx('relative min-w-0', grid && (project ? WORKTREE_GRID.portfolio : WORKTREE_GRID.project), className)}>
      {project ? <ProjectPip project={project} plain className="mb-1.5 md:mb-0" /> : null}
      {identity}
      <div className={cx('mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 pl-[18px] text-xs', grid && 'md:contents')}>
        <div className={cx('min-w-0 items-center', cell(tree.sessions.length > 0))}>
          {tree.sessions.length === 0 ? (
            <span className="text-ink-faint">—</span>
          ) : linked && projectId ? (
            <span className={ABOVE}>
              <SessionStack projectId={projectId} sessions={tree.sessions} />
            </span>
          ) : (
            <Agents sessions={tree.sessions} />
          )}
        </div>
        {/* La racine n'a ni PR ni avance. */}
        <div className={cx('min-w-0 items-center', cell(tree.pr !== null || !tree.root))}>
          {tree.pr ? <PrBadge pr={tree.pr} linked={linked} className={linked ? ABOVE : undefined} /> : tree.root ? null : <span className="text-ink-faint">{t('code.pr.none')}</span>}
        </div>
        <div className={cx('items-center gap-2 md:justify-end', cell(!tree.root || tree.uncommitted > 0))}>
          <DriftSigns ahead={tree.ahead} behind={tree.behind} dirty={tree.uncommitted} zeros={!tree.root} />
        </div>
        <TreeSize tree={tree} className={cx('md:justify-end', cell(tree.sizeBytes !== null))} />
        <span className={cx('tabular-nums text-ink-faint md:justify-end', cell(tree.lastUsedAt !== null))}>{tree.lastUsedAt ? formatAge(tree.lastUsedAt) : '—'}</span>
        <div className={cx(ABOVE, 'ml-auto flex items-center justify-end gap-1 md:ml-0')}>{end}</div>
      </div>
    </div>
  )
}

/** Les agents des sessions vivantes, sans lien : la ligne en est un. */
function Agents({ sessions }: { sessions: TreeRow['sessions'] }) {
  if (sessions.length === 0) return null
  return (
    <span className="inline-flex items-center gap-1">
      {sessions.map((session) => (
        <AgentIcon key={session.id} agent={session.agent} size={13} />
      ))}
    </span>
  )
}

function TreeSize({ tree, className }: { tree: TreeRow; className?: string }) {
  const t = useTranslate()
  const locale = useLocale()
  return (
    <span title={t('code.size')} className={cx('tabular-nums', isHeavy(tree) ? 'text-ink' : 'text-ink-soft', className)}>
      {tree.sizeBytes !== null ? formatBytes(tree.sizeBytes, locale) : '—'}
    </span>
  )
}
