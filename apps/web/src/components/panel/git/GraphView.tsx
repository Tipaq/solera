import { useEffect, useId, useRef, type ReactNode } from 'react'
import { useTranslate } from '../../../lib/i18n'
import type { WorkspaceScope } from '../../../lib/workspace-scope'
import { Banner, PanelEmpty, PanelLoading } from '@solera/ui'
import { GraphHeader, GraphRow } from './GraphRows'
import { RunHighlight, runColor, useHoveredRun, useRunHover, type RunHover } from './lanes'
import type { MenuContext } from './menus'
import { useGraph, type GraphFilters } from './queries'

/**
 * La liste du graphe, partagée par les destinations *Graphe* et *Recherche*.
 *
 * Une seule route les sert : chercher, c'est filtrer le graphe, pas afficher autre
 * chose. Les deux destinations ne diffèrent que par ce qui est posé au-dessus — rien,
 * ou le champ et ses filtres.
 */
export function GraphView({
  scope,
  filters,
  limit,
  onMore,
  selected,
  onSelect,
  menus,
  onOpenThread,
  header,
  head = null,
}: {
  scope: WorkspaceScope
  filters: GraphFilters
  limit: number
  onMore: () => void
  /** Hash du commit ouvert, `''` pour le nœud « en cours », null pour aucun. */
  selected: string | null
  onSelect: (hash: string) => void
  menus: MenuContext
  onOpenThread: (id: string) => void
  /** Ce que la destination pose au-dessus de la liste : le champ de recherche. */
  header?: (count: number) => ReactNode
  /** Le commit extrait, vers lequel l'en-tête sait ramener. */
  head?: string | null
}) {
  const t = useTranslate()
  const { data, error, isPending, isFetching } = useGraph(scope, filters, limit)
  const nodes = data?.nodes ?? []
  const runs = data?.runs ?? []
  const hover = useRunHover()
  const graphId = useId()
  const list = useRef<HTMLDivElement>(null)
  // Le commit extrait n'est pas toujours en tête : `--all` trie toutes les branches par
  // date, et celles des worktrees voisins le repoussent plus bas.
  const headLoaded = head !== null && nodes.some((node) => node.hash === head)
  const toHead = (): void => {
    const row = list.current?.querySelector<HTMLElement>(`[data-hash="${head}"]`)
    row?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    row?.animate([{ backgroundColor: 'var(--sg-accent-wash)' }, { backgroundColor: 'transparent' }], { duration: 1200 })
  }

  return (
    // `@container` : les colonnes suivent la largeur de la **liste**, et non celle de la
    // vue — un commit ouvert à côté lui en prend la moitié.
    <div ref={list} data-graph={graphId} className="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pb-safe">
      <RunHighlight scope={graphId} hover={hover} />
      {header?.(nodes.length)}

      {isPending ? (
        <PanelLoading>{t('git.graph.loading')}</PanelLoading>
      ) : null}

      {error ? (
        <div className="p-2">
          <Banner>{error instanceof Error ? error.message : t('git.graph.error')}</Banner>
        </div>
      ) : null}

      {data && data.nodes === null ? (
        <PanelEmpty>{t('changes.diff.notGitRepo')}</PanelEmpty>
      ) : null}

      {data?.nodes?.length === 0 ? (
        <PanelEmpty>{data.filtered ? t('git.search.empty') : t('git.graph.empty')}</PanelEmpty>
      ) : null}

      {nodes.length > 0 ? <HoverHeader lanes={data?.lanes ?? 1} runs={runs} hover={hover} onHead={headLoaded ? toHead : undefined} /> : null}

      {nodes.map((node, index) => (
        <GraphRow
          key={node.hash || `working-${index}`}
          node={node}
          lanes={data?.lanes ?? 1}
          runs={runs}
          onHoverRun={hover.set}
          selected={selected === node.hash}
          onSelect={() => onSelect(node.hash)}
          menus={menus}
          onOpenThread={onOpenThread}
        />
      ))}

      {/* Les commits plus anciens arrivent seuls quand on atteint le bas. */}
      {data?.hasMore ? <LoadMoreSentinel loading={isFetching} onMore={onMore} label={t('git.graph.loading')} /> : null}
    </div>
  )
}

/** L'en-tête, seul abonné au survol avec la règle de surlignage. */
function HoverHeader({ lanes, runs, hover, onHead }: {
  lanes: number
  runs: (string | null)[]
  hover: RunHover
  onHead?: () => void
}) {
  const run = useHoveredRun(hover)
  return (
    <GraphHeader
      lanes={lanes}
      onHead={onHead}
      hovered={run === null ? null : { name: runs[run] ?? null, color: runColor(run, runs) }}
    />
  )
}

/** Une sentinelle au bas de la liste : visible, elle demande la page suivante. */
function LoadMoreSentinel({ loading, onMore, label }: { loading: boolean; onMore: () => void; label: string }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting) && !loading) onMore() })
    observer.observe(node)
    return () => observer.disconnect()
  }, [loading, onMore])
  return <div ref={ref} className="px-2.5 py-2 text-center text-meta text-ink-faint">{loading ? label : '\u00a0'}</div>
}
