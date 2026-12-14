import { ChevronDown, Pencil } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { CardColumn, CardLinkDto, WorktreeStatusDto } from '@solera/protocol'
import { Menu, MenuItem, cx } from '@solera/ui'
import { CardAttachments } from '../board/CardAttachments'
import { CardBlocks } from '../board/CardBlocks'
import { CardDue, CardParent } from '../board/CardMeta'
import { CardDuplicateOf, CardRelated } from '../board/CardRelations'
import { PrBadge } from '../project/PrBadge'
import { CardRefContext } from '../../lib/card-refs'
import { cardPageHref, type CardNode } from '../../lib/card-tree'
import { useUpdateCard } from '../../lib/cards'
import { shortAgo } from '../../lib/dates'
import { formatDay, formatTokens } from '../../lib/format'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import type { SessionUsage } from './CardSessions'
import { AddButton, PropertyAdder } from './PropertyAdder'
import { DueText, StateChip } from './TaskState'

const COLUMNS: { column: CardColumn; label: MessageKey }[] = [
  { column: 'todo', label: 'cardPage.column.todo' },
  { column: 'in_progress', label: 'cardPage.column.inProgress' },
  { column: 'review', label: 'cardPage.column.review' },
  { column: 'done', label: 'cardPage.column.done' },
  { column: 'abandoned', label: 'cardPage.column.abandoned' },
]

/** L'état d'une carte en pastille ; une abandonnée le dit, plutôt que « Terminé ». */
export function CardStateChip({ node }: { node: CardNode }) {
  const t = useTranslate()
  if (node.card?.column !== 'abandoned') return <StateChip state={node.state} />
  return <span className="rounded bg-surface-high px-1.5 py-px text-meta font-medium whitespace-nowrap text-ink-faint">{t('cardPage.column.abandoned')}</span>
}

/** Le menu d'état d'une carte : la pastille, et les colonnes où l'envoyer. */
export function CardStateMenu({ node }: { node: CardNode }) {
  const t = useTranslate()
  const card = node.card!
  const update = useUpdateCard(node.project.id)
  return (
    <Menu
      align="start"
      trigger={
        <button type="button" className="flex items-center gap-1 rounded px-1 hover:bg-surface-high"><CardStateChip node={node} /><ChevronDown size={13} className="text-ink-faint" /></button>
      }
    >
      {COLUMNS.map((entry) => (
        <MenuItem key={entry.column} disabled={entry.column === card.column} onSelect={() => update.mutate({ id: card.id, column: entry.column })}>{t(entry.label)}</MenuItem>
      ))}
    </Menu>
  )
}

/** Le dernier arbre de travail de chaque carte, par id de carte. */
export type TreeOf = ReadonlyMap<string, WorktreeStatusDto>

/**
 * Le panneau Infos d'une carte (#352) : ses propriétés, qui se lisent et s'ouvrent d'un
 * crayon au survol, ce que la page ne montre nulle part ailleurs (l'arbre de travail, la
 * dernière activité, les jetons), « Ajouter une propriété », et les pièces jointes.
 */
export function CardInfos({ node, usage, treeOf }: { node: CardNode; usage: SessionUsage; treeOf: TreeOf }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const card = node.card!
  const projectId = node.project.id
  const [openField, setOpenField] = useState<string | null>(null)
  const selectCard = (number: number) => navigate(cardPageHref(projectId, number))

  const infoRow = (label: MessageKey, value: ReactNode) => (
    <>
      <dt className="pt-1 text-xs text-ink-faint">{t(label)}</dt>
      <dd className="min-w-0 text-sm text-ink-soft">{value}</dd>
    </>
  )
  const readLinks = (links: readonly Pick<CardLinkDto, 'id' | 'number' | 'title'>[]) =>
    links.length ? (
      <span className="flex flex-col">
        {links.map((link) => (
          <Link key={link.id} to={cardPageHref(projectId, link.number)} className="truncate hover:text-ink hover:underline">#{link.number} {link.title}</Link>
        ))}
      </span>
    ) : <span className="text-ink-faint">—</span>
  // Une valeur se lit ; au survol, un crayon ouvre le vrai champ, pour elle seule.
  const field = (key: string, read: ReactNode, editor: ReactNode) =>
    openField === key ? (
      <span className="flex items-start gap-2">{editor}<button type="button" onClick={() => setOpenField(null)} className="shrink-0 pt-1 text-xs text-accent hover:underline">{t('cardPage.ok')}</button></span>
    ) : (
      <span className="group/field flex items-start gap-1.5">
        <span className="min-w-0 flex-1">{read}</span>
        <button type="button" title={t('cardPage.edit')} aria-label={t('cardPage.edit')} onClick={() => setOpenField(key)} className="shrink-0 pt-0.5 text-ink-faint opacity-0 group-hover/field:opacity-100 focus-visible:opacity-100 hover:text-ink"><Pencil size={12} /></button>
      </span>
    )
  const opened = (children: ReactNode) => (
    <div className="flex flex-col gap-1 rounded-lg border border-accent/40 p-2">
      {children}
      <button type="button" onClick={() => setOpenField(null)} className="self-end text-xs text-accent hover:underline">{t('cardPage.ok')}</button>
    </div>
  )

  const tree = treeOf.get(card.id)
  const branch = tree ? (() => {
    const files = tree.modified + tree.untracked
    const bits = [
      tree.state === 'dirty' ? t(files > 1 ? 'cardPage.branch.dirty.other' : 'cardPage.branch.dirty.one', { count: files }) : null,
      tree.unmergedCommits && tree.ahead ? t(tree.ahead > 1 ? 'cardPage.branch.ahead.other' : 'cardPage.branch.ahead.one', { count: tree.ahead }) : null,
      tree.behind ? t('cardPage.branch.behind', { count: tree.behind }) : null,
      tree.conflicts ? t('cardPage.branch.conflicts') : null,
      tree.state === 'merged' ? t('cardPage.branch.merged') : null,
    ].filter(Boolean)
    return (
      <span className="inline-flex min-w-0 flex-col pt-0.5">
        <span className="truncate font-mono text-xs text-ink">{tree.branch ?? tree.name}</span>
        {bits.length ? <span className={cx('text-xs', tree.conflicts ? 'text-critical' : tree.state === 'dirty' ? 'text-caution' : 'text-ink-faint')}>{bits.join(' · ')}</span> : null}
      </span>
    )
  })() : null
  const last = Math.max(0, ...node.sessions.map((session) => usage.get(session.id)?.updatedAt ?? 0))
  const tokens = node.sessions.reduce((sum, session) => sum + (usage.get(session.id)?.tokens ?? 0), 0)

  return (
    <div className="flex flex-col gap-10">
      <section className="flex flex-col gap-4">
        <CardRefContext.Provider value={projectId}>
          <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5">
            {infoRow('cardPage.info.state', <CardStateMenu node={node} />)}
            {infoRow('cardPage.info.created', <span className="inline-block pt-0.5 text-sm">{formatDay(card.createdAt)} <span className="text-ink-faint">{t('cardPage.info.by', { name: card.createdByName })}</span></span>)}
            {card.updatedAt > card.createdAt + 60_000 ? infoRow('cardPage.info.updated', <span className="inline-block pt-0.5 text-sm">{formatDay(card.updatedAt)}</span>) : null}
            {card.parent || openField === 'parent' ? infoRow('cardPage.info.parent', field('parent', readLinks(card.parent ? [card.parent] : []), <CardParent card={card} projectId={projectId} onSelectCard={selectCard} />)) : null}
            {node.dueAt || openField === 'due' ? infoRow('cardPage.info.due', field('due', node.dueAt ? <DueText dueAt={node.dueAt} late={node.late} /> : <span className="text-ink-faint">—</span>, <CardDue card={card} projectId={projectId} />)) : null}
            {card.duplicateOf || openField === 'duplicate' ? infoRow('cardPage.info.duplicate', field('duplicate', readLinks(card.duplicateOf ? [card.duplicateOf] : []), <CardDuplicateOf card={card} projectId={projectId} onSelectCard={selectCard} />)) : null}
            {node.pr ? infoRow('cardPage.info.pr', <span className="inline-block pt-0.5"><PrBadge pr={node.pr} linked /></span>) : null}
            {branch ? infoRow('cardPage.info.branch', branch) : null}
            {last ? infoRow('cardPage.info.lastActivity', <span className="inline-block pt-0.5 text-sm">{shortAgo(last)}</span>) : null}
            {(card.blockedBy.length || card.blocks.length) && openField !== 'blocks'
              ? infoRow('cardPage.info.blocks', field('blocks', (
                <span className="flex flex-col gap-1">
                  {card.blockedBy.length ? <span><span className="text-xs text-ink-faint">{t('cardPage.info.waitsFor')} </span>{readLinks(card.blockedBy)}</span> : null}
                  {card.blocks.length ? <span><span className="text-xs text-ink-faint">{t('cardPage.info.unblocks')} </span>{readLinks(card.blocks)}</span> : null}
                </span>
              ), <span />))
              : null}
            {card.related.length && openField !== 'related' ? infoRow('cardPage.info.related', field('related', readLinks(card.related), <span />)) : null}
            {card.referencedBy.length ? infoRow('cardPage.info.citedBy', readLinks(card.referencedBy)) : null}
            {tokens ? infoRow('cardPage.info.tokens', <span className="inline-block pt-0.5 text-sm tabular-nums">{formatTokens(tokens, { style: 'compact' })}</span>) : null}
          </dl>
          {openField === 'blocks' ? opened(<CardBlocks card={card} projectId={projectId} onSelectCard={selectCard} />) : null}
          {openField === 'related' ? opened(<CardRelated card={card} projectId={projectId} onSelectCard={selectCard} />) : null}
          <div className="-mt-2 -ml-2"><PropertyAdder card={card} projectId={projectId} trigger={<AddButton>{t('cards.property.add')}</AddButton>} /></div>
        </CardRefContext.Provider>
      </section>
      <CardAttachments
        key={card.id}
        cardId={card.id}
        projectId={projectId}
        compact
        addButton={(open, pending) => <AddButton disabled={pending} onClick={open}>{t(pending ? 'cardPage.files.sending' : 'cardPage.files.add')}</AddButton>}
      />
    </div>
  )
}
