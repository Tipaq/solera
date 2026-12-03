import { Cloud, GitBranch } from 'lucide-react'
import type { JournalEntryDto } from '@solera/protocol'
import { Button, cx } from '@solera/ui'
import { BranchDiffDrawer } from '../code/BranchDiffDrawer'
import { CardRef } from '../code/CardRef'
import { BranchDot } from '../code/VerdictDot'
import { DriftSigns } from '../code/DriftSigns'
import { WORKTREE_GRID, WorktreeLine, WorktreeLineHeader } from '../code/WorktreeLine'
import type { ActivityRow } from '../../lib/activity-rows'
import { formatAge } from '../../lib/format'
import type { BranchInfo, TreeRow } from '../../lib/code-model'
import { useTranslate } from '../../lib/i18n'
import { laneAnchor, type LaneItem, type LaneLayout } from '../../lib/travail-lanes'
import { branchLabel, MergedBranches, useBranchActions } from './BranchLane'
import { CleanupSection, GroupHeading, MERGED_KEY, groupTitle } from './CouloirsView'
import { GestureMenu } from './GestureMenu'
import { usePrimaryAction, useTreeActions } from './useTreeActions'
import { PrBadge } from '../project/PrBadge'

type Layout = LaneLayout<ActivityRow, JournalEntryDto>
type Item = LaneItem<ActivityRow, JournalEntryDto>

/** Ce qui se pose au-dessus du bouton étiré d'une ligne : il reste un geste à part. */
const ABOVE = 'relative z-[1]'

/**
 * Une ligne : carte bordée au téléphone (T-6.5), rangée du tableau au-delà (T-6.1), sur
 * la grille de `WorktreeLine`.
 */
const ROW = 'relative rounded-xl border border-line px-3 py-3 md:rounded-none md:border-0 md:px-0 md:py-2.5'

/**
 * La vue « Tableau » de Travail (`projet.md` T-6) : une ligne par arbre, puis par branche
 * sans worktree, sur la même disposition que « Par arbre » (`laneLayout`) : mêmes
 * regroupements, même tri, « À nettoyer » et les branches fusionnées en bas.
 */
export function TableView({ projectId, layout, onOpen }: { projectId: string; layout: Layout; onOpen: (key: string) => void }) {
  const t = useTranslate()
  const row = (item: Item) =>
    item.kind === 'tree' ? (
      <TreeLine key={item.lane.tree.key} projectId={projectId} tree={item.lane.tree} onOpen={onOpen} />
    ) : (
      <BranchRowLine key={item.branch.key} projectId={projectId} branch={item.branch} />
    )
  const list = (items: Item[]) => <ul className="flex flex-col gap-2 md:gap-0 md:divide-y md:divide-line">{items.map(row)}</ul>
  const items: Item[] = [...layout.trees.map((lane) => ({ kind: 'tree' as const, lane })), ...layout.branches.map((branch) => ({ kind: 'branch' as const, branch }))]

  return (
    <div className="flex flex-col gap-6" role="region" aria-label={t('travail.table.label')}>
      <div className="flex flex-col gap-4">
        <WorktreeLineHeader />
        {layout.groups
          ? layout.groups.map((group) => (
              <section key={group.key} aria-label={groupTitle(t, group.label)} className="flex flex-col gap-1">
                <GroupHeading label={groupTitle(t, group.label)} count={group.items.length} />
                {list(group.items)}
              </section>
            ))
          : list(items)}
      </div>

      {layout.cleanup ? (
        <CleanupSection cleanup={layout.cleanup}>
          <ul className="flex flex-col gap-2 opacity-80 md:gap-0 md:divide-y md:divide-line">
            {layout.cleanup.lanes.map((lane) => (
              <TreeLine key={lane.tree.key} projectId={projectId} tree={lane.tree} onOpen={onOpen} />
            ))}
          </ul>
        </CleanupSection>
      ) : null}

      {layout.merged ? <MergedBranches branches={layout.merged.branches} open={layout.merged.open} anchorId={laneAnchor(MERGED_KEY)} /> : null}
    </div>
  )
}

/**
 * La ligne d'un arbre (T-6.2), en densité pleine. Toute la ligne ouvre son tiroir ; la
 * carte, les sessions, la PR et les gestes restent à part, au-dessus. Le geste que le
 * verdict appelle se montre en clair au téléphone seulement, et en tête du menu partout.
 */
export function TreeLine({ projectId, tree, onOpen }: { projectId: string; tree: TreeRow; onOpen: (key: string) => void }) {
  const t = useTranslate()
  const actions = useTreeActions(projectId, tree, { long: true })
  const primary = usePrimaryAction(projectId, tree)
  const name = tree.branch ?? tree.name

  return (
    <li data-tree-line={tree.key}>
      <WorktreeLine
        tree={tree}
        density="full"
        projectId={projectId}
        open={{ onClick: () => onOpen(tree.key), title: t('travail.lane.open', { branch: name }) }}
        className={cx(ROW, 'transition-colors hover:bg-surface-high/60', tree.root && 'md:bg-surface/40')}
        end={
          <>
            {primary ? (
              <Button size="sm" variant="ghost" icon={primary.icon} onClick={primary.run} className="md:hidden">
                {primary.label}
              </Button>
            ) : null}
            <GestureMenu
              label={t('travail.lane.gestures', { branch: name })}
              lead={primary}
              // Le geste principal n'est pas répété plus bas : « Relire » ouvre la PR, « Nettoyer » nettoie l'arbre.
              gestures={actions.filter((action) => !(primary?.key === 'clean' && action.key === 'clean') && !(primary?.key === 'review' && action.key === 'pr'))}
              align="end"
            />
          </>
        }
      />
    </li>
  )
}

/**
 * La ligne d'une branche sans arbre (T-6.3), sur la grille des arbres : son genre, sa
 * carte, « sans arbre », sa PR, son avance (vide une fois fusionnée), l'âge de son
 * dernier commit, et ses gestes (T-13.2) dans le menu.
 */
export function BranchRowLine({ projectId, branch }: { projectId: string; branch: BranchInfo }) {
  const t = useTranslate()
  const { actions, compare, closeCompare, base } = useBranchActions(projectId, branch)
  const label = branchLabel(branch)
  return (
    <li data-branch-line={branch.name} className={cx(ROW, WORKTREE_GRID.project)}>
      <div className="flex min-w-0 items-start gap-2.5">
        <BranchDot kind={branch.kind} className="mt-1.5" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-1.5">
            {branch.remoteOnly ? <Cloud size={12} aria-hidden className="shrink-0 text-ink-faint" /> : <GitBranch size={12} aria-hidden className="shrink-0 text-ink-faint" />}
            <span className="min-w-0 truncate font-mono text-code">{label}</span>
            <span className="shrink-0 text-xs text-ink-soft">{t(`code.branchKind.${branch.kind}`)}</span>
          </div>
          {branch.card ? <CardRef projectId={projectId} card={branch.card} /> : null}
        </div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1.5 pl-[18px] text-xs md:contents">
        <span className="text-ink-faint">{t('travail.table.noTree')}</span>
        <span className="min-w-0 truncate text-ink-soft">{branch.pr ? <PrBadge pr={branch.pr} linked className={ABOVE} /> : '—'}</span>
        <span className="flex items-center gap-2 tabular-nums md:justify-end">
          {branch.merged || branch.ahead === null ? null : <DriftSigns ahead={branch.ahead} behind={branch.behind ?? 0} zeros />}
        </span>
        <span className="hidden text-ink-faint md:block md:text-right">—</span>
        <span className="tabular-nums text-ink-faint md:text-right">{branch.lastCommitAt !== null ? formatAge(branch.lastCommitAt) : '—'}</span>
        <div className="ml-auto flex items-center justify-end md:ml-0">
          <GestureMenu label={t('travail.lane.gestures', { branch: label })} gestures={actions} align="end" />
        </div>
      </div>
      <BranchDiffDrawer projectId={projectId} base={base} branch={branch.name} open={compare} onClose={closeCompare} />
    </li>
  )
}

