import { Cloud, GitBranch, Layers } from 'lucide-react'
import { cx } from '@solera/ui'
import { formatAge } from '../../lib/format'
import { BEHIND_ALERT, type BranchInfo, type TreeRow } from '../../lib/code-model'
import { useTranslate } from '../../lib/i18n'
import { MilestoneChip } from '../code/MilestoneChip'
import { BranchDot } from '../code/VerdictDot'
import { DriftSigns } from '../code/DriftSigns'
import { WorktreeLine } from '../code/WorktreeLine'
import { PrBadge } from '../project/PrBadge'
import { CardLabel } from '../cards/CardLabel'

const ITEM = 'flex w-full min-w-0 items-start gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-accent'

/**
 * L'index des arbres de Travail (`projet.md` T-3), en colonne à gauche : « Tous », un
 * arbre par ligne compacte (`WorktreeLine`), puis les branches sans arbre.
 *
 * Deux usages, un seul dessin : en mode `filter` (« Par moment »), un clic restreint le
 * fil à l'élément, surligné tant qu'il est choisi ; en mode `scroll` (« Par arbre »), il
 * fait défiler jusqu'à son couloir, et la ligne « Projet » mène à ce qui ne vit dans
 * aucun arbre.
 */
export function TravailIndex({
  trees,
  branches,
  current,
  onChoose,
  mode,
  project = false,
}: {
  trees: TreeRow[]
  branches: BranchInfo[]
  /** La clé choisie (filtre) ou surlignée (défilement) ; null : « Tous ». */
  current: string | null
  onChoose: (key: string | null) => void
  mode: 'filter' | 'scroll'
  /** La ligne « Projet », en mode défilement seulement. */
  project?: boolean
}) {
  const t = useTranslate()
  const state = (key: string | null) => (current === key ? 'bg-surface-high' : 'hover:bg-surface-high/60')
  const filtering = mode === 'filter'
  return (
    <nav aria-label={t('travail.index.label')}>
      <ul className="flex flex-col gap-0.5 px-4 pt-2.5 pb-2">
        <li>
          <button type="button" onClick={() => onChoose(null)} aria-current={filtering && current === null ? 'true' : undefined} className={cx(ITEM, filtering ? state(null) : 'hover:bg-surface-high/60')}>
            <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full border border-ink-faint" />
            <span className="min-w-0 flex-1 text-sm font-medium">{t('travail.index.all')}</span>
            <span className="text-xs text-ink-faint">{t(filtering ? 'travail.index.wholeThread' : 'travail.index.top')}</span>
          </button>
        </li>
        {trees.map((tree) => (
          <li key={tree.key}>
            <WorktreeLine
              tree={tree}
              density="compact"
              open={{ onClick: () => onChoose(tree.key), current: current === tree.key }}
              className={cx('rounded-md px-2 py-1.5 transition-colors', state(tree.key))}
            />
          </li>
        ))}
        {branches.length > 0 ? (
          <li className="mt-2 flex items-center gap-1.5 border-t border-line px-2 pt-3 pb-1 text-meta font-medium tracking-wide text-ink-faint uppercase">
            <GitBranch size={11} aria-hidden /> {t('travail.index.branches')}
          </li>
        ) : null}
        {branches.map((branch) => (
          <li key={branch.key}>
            <IndexBranch branch={branch} className={cx(ITEM, state(branch.key))} current={current === branch.key} onClick={() => onChoose(branch.key)} />
          </li>
        ))}
        {project && !filtering ? (
          <li className="mt-2 border-t border-line pt-2">
            <button type="button" onClick={() => onChoose('projet')} className={cx(ITEM, state('projet'))}>
              <Layers size={13} aria-hidden className="mt-0.5 shrink-0 text-ink-faint" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm font-medium">{t('travail.index.project')}</span>
                <span className="text-xs text-ink-faint">{t('travail.index.projectHint')}</span>
              </span>
            </button>
          </li>
        ) : null}
      </ul>
    </nav>
  )
}

/** Une branche sans arbre dans l'index : son genre, sa PR, sa carte, son dernier commit. */
function IndexBranch({ branch, className, current, onClick }: { branch: BranchInfo; className: string; current: boolean; onClick: () => void }) {
  const t = useTranslate()
  return (
    <button type="button" onClick={onClick} aria-current={current ? 'true' : undefined} className={className} title={branch.name}>
      <BranchDot kind={branch.kind} className="mt-1.5" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          {branch.remoteOnly ? <Cloud size={12} aria-hidden className="shrink-0 text-ink-faint" /> : <GitBranch size={12} aria-hidden className="shrink-0 text-ink-faint" />}
          <span className="min-w-0 truncate font-mono text-sm">{branch.name}</span>
        </span>
        <span className="min-w-0 truncate text-xs text-ink-soft">
          {branch.pr && branch.kind === 'pr' ? <PrBadge pr={branch.pr} /> : t(`code.branchKind.${branch.kind}`)}
        </span>
        {branch.card ? (
          <span className="flex min-w-0 items-center gap-1.5 text-micro text-ink-faint">
            <CardLabel number={branch.card.number} title={branch.card.title} />
            {branch.card.milestone ? <MilestoneChip milestone={branch.card.milestone} /> : null}
          </span>
        ) : null}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1 text-xs tabular-nums text-ink-faint">
        {branch.lastCommitAt !== null ? <span>{formatAge(branch.lastCommitAt)}</span> : null}
        {branch.merged || branch.ahead === null ? null : (
          <DriftSigns ahead={branch.ahead} behind={branch.behind ?? 0} alert={BEHIND_ALERT.line} />
        )}
      </span>
    </button>
  )
}
