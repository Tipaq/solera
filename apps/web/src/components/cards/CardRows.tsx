import { ArrowUpRight, Check, ChevronDown, ChevronRight, FileText, Layers, MoreHorizontal, Play, Trash2 } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { IconButton, Menu, MenuItem, MenuSeparator, cx } from '@solera/ui'
import type { StatusOf } from '../../lib/card-state'
import { cardNodeHref, type CardNode } from '../../lib/card-tree'
import { useDeleteCard, useMoveCard } from '../../lib/cards'
import { newSessionHref } from '../../lib/hrefs'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import { StackBar } from './TaskState'
import { ActionLink, edgeOf, type CardStatus } from './card-status'

/** Un groupe de lignes, replié ou non, sous son titre et son compte. */
export function CardGroup({ title, count, startOpen, children }: { title: string; count: number; startOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(startOpen)
  // Une recherche ou un filtre déplie tout ; on peut ensuite replier à la main.
  useEffect(() => setOpen(startOpen), [startOpen])
  return (
    <div className="flex flex-col gap-1.5">
      <button type="button" onClick={() => setOpen(!open)} className="flex items-center gap-1.5 self-start text-xs font-medium text-ink-soft hover:text-ink">
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {title} <span className="tabular-nums text-ink-faint">{count}</span>
      </button>
      {open ? children : null}
    </div>
  )
}

const MENU_COLUMNS: { column: 'todo' | 'in_progress' | 'review' | 'done'; label: MessageKey }[] = [
  { column: 'todo', label: 'cardRows.column.todo' },
  { column: 'in_progress', label: 'cardRows.column.inProgress' },
  { column: 'review', label: 'cardRows.column.review' },
  { column: 'done', label: 'cardRows.column.done' },
]

/** Le ⋯ d'une ligne de carte : les mêmes gestes que dans la colonne, et l'état d'un clic. */
function CardRowMenu({ node }: { node: CardNode }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const move = useMoveCard()
  const remove = useDeleteCard(node.project.id)
  if (!node.card) return null
  const card = node.card
  return (
    <span onClick={(event) => event.stopPropagation()} className="-mr-1 shrink-0">
      <Menu
        trigger={
          <IconButton label={t('cardRows.menu', { number: card.number })} size="sm" className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100">
            <MoreHorizontal size={14} />
          </IconButton>
        }
      >
        <MenuItem icon={<ArrowUpRight size={14} />} onSelect={() => navigate(cardNodeHref(node))}>{t('cardRows.open')}</MenuItem>
        <MenuItem icon={<Play size={14} />} onSelect={() => navigate(newSessionHref(node.project.id, { card: card.id }))}>{t('cardRows.newSession')}</MenuItem>
        <MenuSeparator />
        {MENU_COLUMNS.map(({ column, label }) => (
          <MenuItem
            key={column}
            icon={card.column === column ? <Check size={14} /> : <span className="size-3.5" />}
            disabled={card.column === column}
            onSelect={() => move.mutate({ id: card.id, projectId: node.project.id, column })}
          >
            {t(label)}
          </MenuItem>
        ))}
        <MenuSeparator />
        <MenuItem
          icon={<Trash2 size={14} />}
          tone="critical"
          onSelect={() => {
            if (window.confirm(t('cardRows.deleteConfirm', { number: card.number, title: node.title }))) remove.mutate(card.id)
          }}
        >
          {t('cardRows.delete')}
        </MenuItem>
      </Menu>
    </span>
  )
}

/** Une ligne par carte : bord d'état, état en trois mots, barre, geste ; une carte mère se déplie. */
export function CardRows({ nodes, statusOf, statusLine }: { nodes: CardNode[]; statusOf: StatusOf; statusLine: (node: CardNode) => CardStatus }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const row = (node: CardNode, depth: number): ReactNode => {
    const expandable = node.children.length > 0
    const isOpen = open.has(node.key)
    const status = statusLine(node)
    return (
      <div key={node.key} className="flex flex-col gap-1.5">
        <div
          role="button"
          tabIndex={0}
          onClick={() => navigate(cardNodeHref(node))}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && event.target === event.currentTarget) navigate(cardNodeHref(node))
          }}
          className={cx('group/row flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border border-line bg-canvas py-2 pr-3 transition hover:bg-accent-wash/50', edgeOf(node, statusOf), node.state === 'done' && 'opacity-60')}
          style={{ marginLeft: depth * 24, paddingLeft: 6 }}
        >
          <span className="flex shrink-0 items-center gap-1">
            {expandable ? (
              <button
                type="button"
                aria-label={t(isOpen ? 'cardRows.collapse' : 'cardRows.expand')}
                aria-expanded={isOpen}
                onClick={(event) => {
                  event.stopPropagation()
                  setOpen((current) => {
                    const next = new Set(current)
                    if (next.has(node.key)) next.delete(node.key)
                    else next.add(node.key)
                    return next
                  })
                }}
                className="flex size-5 items-center justify-center rounded text-ink-faint hover:text-ink"
              >
                {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
            ) : <span className="size-5" />}
            <span title={expandable ? t('cardRows.parent', { count: node.children.length }) : t('cardRows.card')} className="flex size-5 items-center justify-center text-ink-faint">
              {expandable ? <Layers size={15} /> : <FileText size={14} />}
            </span>
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium text-ink">{node.title} <span className="font-normal text-ink-faint">#{node.card?.number}</span></span>
            </span>
            <span className={cx('truncate text-xs', status.tone)} title={status.title}>{status.text}</span>
          </span>
          <span className="hidden w-36 shrink-0 items-center gap-2 md:flex"><StackBar progress={node} className="flex-1" /><span className="text-[11px] tabular-nums text-ink-faint">{node.done}/{node.total}</span></span>
          {/* `min-w-24` et non `w-24` : « Valider (terminée) » est plus large, et recouvrait l’avancement (#473). */}
          <span className="flex min-w-24 shrink-0 justify-end"><ActionLink action={status.action} tone={status.tone} /></span>
          <CardRowMenu node={node} />
        </div>
        {isOpen ? node.children.map((child) => row(child, depth + 1)) : null}
      </div>
    )
  }
  return <div className="flex flex-col gap-1.5">{nodes.map((node) => row(node, 0))}</div>
}
