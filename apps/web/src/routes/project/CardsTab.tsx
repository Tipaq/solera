import { useState } from 'react'
import type { ProjectDto } from '@solera/protocol'
import { CardGroup, CardRows } from '../../components/cards/CardRows'
import { NewCardDialog } from '../../components/cards/NewCardDialog'
import { useCardStatus } from '../../components/cards/card-status'
import { CreateButton, ListBar, ListFilter, ListSearch } from '../../components/page/ListBar'
import { flattenTree, type CardNode } from '../../lib/card-tree'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import type { TaskState } from '../../lib/task-state'
import type { CardTree } from '../../lib/use-card-tree'

const isReady = (node: CardNode) =>
  flattenTree([node]).some((entry) => entry.card && entry.children.length === 0 && entry.state === 'todo' && entry.waitingOn.length === 0 && entry.live.length === 0)

type FilterKey = 'all' | 'asks' | 'live' | 'ready' | 'blocked'
const FILTERS: { key: FilterKey; label: MessageKey; test: (node: CardNode) => boolean }[] = [
  { key: 'all', label: 'cardsTab.filter.all', test: () => true },
  { key: 'asks', label: 'cardsTab.filter.asks', test: (node) => node.asks.length > 0 },
  { key: 'live', label: 'cardsTab.filter.live', test: (node) => node.live.some((session) => session.status === 'running') },
  { key: 'ready', label: 'cardsTab.filter.ready', test: isReady },
  { key: 'blocked', label: 'cardsTab.filter.blocked', test: (node) => flattenTree([node]).some((entry) => entry.waitingOn.length > 0) },
]

/** Une carte, ou l'une de ses sous-cartes, répond-elle à la recherche ? */
function matches(node: CardNode, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/^#/, '')
  if (!q) return true
  return flattenTree([node]).some((entry) => entry.title.toLowerCase().includes(q) || String(entry.card?.number ?? '') === q)
}

/** Un seul axe : l'état. Cartes mères et cartes seules ensemble ; ce qui bouge déplié, le reste replié. */
const GROUPS: { state: TaskState; title: MessageKey; open: boolean }[] = [
  { state: 'in_progress', title: 'cardsTab.group.inProgress', open: true },
  { state: 'review', title: 'cardsTab.group.review', open: true },
  { state: 'clarify', title: 'cardsTab.group.clarify', open: true },
  { state: 'todo', title: 'cardsTab.group.todo', open: false },
  { state: 'done', title: 'cardsTab.group.done', open: false },
]

/** L'onglet Cartes d'un projet : chercher, filtrer, créer ; les cartes de premier niveau, par état. */
export function CardsTab({ project, node, tree }: { project: ProjectDto; node: CardNode | null; tree: CardTree }) {
  const t = useTranslate()
  const statusLine = useCardStatus(tree.index, tree.statusOf)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FilterKey>('all')
  const [creating, setCreating] = useState(false)
  const cards = node?.children ?? []
  const active = FILTERS.find((entry) => entry.key === filter)!
  const list = cards.filter((entry) => matches(entry, query) && active.test(entry))
  const groups = GROUPS.map((group) => ({ ...group, nodes: list.filter((entry) => entry.state === group.state) })).filter((group) => group.nodes.length > 0)
  return (
    <>
      <ListBar>
        <ListSearch value={query} onChange={setQuery} placeholder={t('cardsTab.search')} />
        <span className="flex flex-wrap gap-1">
          {FILTERS.filter((entry) => entry.key !== 'all').map((entry) => {
            const count = cards.filter(entry.test).length
            return (
              <ListFilter key={entry.key} active={filter === entry.key} onClick={() => setFilter(filter === entry.key ? 'all' : entry.key)}>
                {entry.key === 'asks' && count ? <span className="size-1.5 rounded-full bg-caution" /> : null}
                {entry.key === 'live' && count ? <span className="size-1.5 animate-pulse rounded-full bg-accent" /> : null}
                {t(entry.label)} <span className="tabular-nums text-ink-faint">{count}</span>
              </ListFilter>
            )
          })}
        </span>
        <CreateButton onClick={() => setCreating(true)}>{t('cardsTab.new')}</CreateButton>
      </ListBar>
      <div className="flex min-w-0 flex-col gap-5 px-3 py-4 md:px-5">
        <section className="flex flex-col gap-3">
          <div className="flex flex-col gap-2">
            {groups.map((group) => (
              <CardGroup key={group.state} title={t(group.title)} count={group.nodes.length} startOpen={group.open || query.trim() !== '' || filter !== 'all'}>
                <CardRows nodes={group.nodes} statusOf={tree.statusOf} statusLine={statusLine} />
              </CardGroup>
            ))}
            {list.length === 0 ? <span className="text-sm text-ink-faint">{t('cardsTab.none')}</span> : null}
          </div>
        </section>
      </div>
      <NewCardDialog project={project} open={creating} onOpenChange={setCreating} />
    </>
  )
}
