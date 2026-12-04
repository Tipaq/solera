import { Link } from 'react-router-dom'
import type { JournalEntryDto, ProjectDto } from '@solera/protocol'
import { Button, EmptyLine, cx } from '@solera/ui'
import { formatBytes, formatDayLong, formatTime } from '../../lib/format'
import { useLocale, useTranslate, pluralOf } from '../../lib/i18n'
import type { JournalDay } from '../../lib/journal'
import { foldedOffers, type WorkCleanOffer, type WorkTree } from '../../lib/portfolio-work'
import { sizeOf } from '../../lib/travail-clean'
import { WorktreeLine, WorktreeLineHeader } from '../code/WorktreeLine'
import { JOURNAL_KIND_ICONS, journalDestination, journalIconTone } from '../journal/journal-marks'
import { ProjectAvatar } from '../ProjectAvatar'
import { SectionTitle } from '../places/SectionTitle'
import { CleanChooser } from './PortfolioClean'

type WorkProject = Pick<ProjectDto, 'id' | 'name' | 'image' | 'color'>
type Tree = WorkTree<ProjectDto>

/*
 * Les pièces de Travail au portefeuille (#238, `coque.md` PF-17 à PF-21) : la ligne d'un
 * arbre, le repli des fusionnés et le fil Par moment. La page les range ; ici rien ne lit
 * le serveur.
 */

/** L'adresse d'un arbre dans Travail de son projet (PF-21). */
export function treeHref(tree: Tree): string {
  return `/p/${tree.project.id}/travail?arbre=${encodeURIComponent(tree.key)}`
}

/**
 * Les arbres en lignes pleines (`WorktreeLine`) : bordées sous l'en-tête d'un projet
 * (`group`), ou en une seule table avec la colonne Projet et ses en-têtes (`table`). Au
 * téléphone, la ligne s'empile. Chacune mène à l'arbre, dans Travail de son projet.
 */
export function WorkTreeList({ trees, mode }: { trees: Tree[]; mode: 'group' | 'table' }) {
  if (trees.length === 0) return null
  return (
    <div className="flex flex-col">
      {mode === 'table' ? <WorktreeLineHeader project className="px-3" /> : null}
      <ul className={cx('divide-y divide-line', mode === 'group' && 'rounded-xl border border-line')}>
        {trees.map((tree) => (
          <li key={`${tree.project.id}:${tree.key}`} data-work-tree={`${tree.project.id}:${tree.key}`}>
            <WorktreeLine
              tree={tree}
              density="full"
              open={{ to: treeHref(tree) }}
              project={mode === 'table' ? tree.project : undefined}
              className="px-3 py-2.5 transition-colors hover:bg-surface-high/40"
            />
          </li>
        ))}
      </ul>
    </div>
  )
}

/**
 * Le repli des arbres fusionnés (PF-17) : leur nombre, leur place, « rien à perdre », et
 * « Nettoyer », qui ne propose que ceux-là, projet par projet.
 */
export function WorkFolded({ trees, offers }: { trees: Tree[]; offers: WorkCleanOffer<ProjectDto>[] }) {
  const t = useTranslate()
  const lang = useLocale()
  if (trees.length === 0) return null
  const bytes = sizeOf(trees)
  return (
    <div data-work-folded className="flex min-h-11 items-center gap-2 px-3 py-1 text-xs text-ink-faint">
      <span aria-hidden className="size-2 shrink-0 rounded-full bg-positive/60" />
      <span className="min-w-0 truncate">
        {[t(`travail.cleanup.toggle.${pluralOf(trees.length)}`, { count: trees.length }), bytes !== null ? formatBytes(bytes, lang) : null, t('travail.cleanup.nothingLost')]
          .filter(Boolean)
          .join(' · ')}
      </span>
      <CleanChooser
        targets={foldedOffers(trees, offers)}
        trigger={(open) => (
          <Button size="sm" variant="ghost" onClick={open} className="shrink-0">
            {t('travail.cleanup.action')}
          </Button>
        )}
      />
    </div>
  )
}

/**
 * Par moment (PF-19) : le fil de tous les projets, par jour. Une ligne : l'heure, la
 * nature, le titre, puis le projet (son nom à partir de `sm`) ; elle mène où l'événement
 * mène, quand il mène quelque part.
 */
export function WorkMoments({ days, projects }: { days: JournalDay[]; projects: ReadonlyMap<string, WorkProject> }) {
  const t = useTranslate()
  const lang = useLocale()
  if (days.length === 0) return <EmptyLine>{t('portfolio.work.emptyPeriod')}</EmptyLine>
  return (
    <div className="flex flex-col gap-5">
      {days.map((day) => (
        <section key={day.at} data-work-day className="flex flex-col gap-1">
          <SectionTitle count={day.entries.length}>
            <span className="inline-block first-letter:uppercase">{formatDayLong(day.at, lang)}</span>
          </SectionTitle>
          <ul className="flex flex-col border-l border-line pl-3">
            {day.entries.map((entry) => (
              <MomentLine key={entry.id} entry={entry} project={projects.get(entry.projectId)} time={formatTime(entry.at, lang)} />
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}

function MomentLine({ entry, project, time }: { entry: JournalEntryDto; project: WorkProject | undefined; time: string }) {
  const to = journalDestination(entry)
  const body = (
    <>
      <span className="w-11 shrink-0 text-xs tabular-nums text-ink-faint">{time}</span>
      <span aria-hidden className={cx('flex shrink-0', journalIconTone(entry))}>
        {JOURNAL_KIND_ICONS[entry.kind]}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm">{entry.title}</span>
      {project ? (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-ink-faint" title={project.name}>
          <ProjectAvatar project={project} className="size-3.5" />
          <span className="hidden max-w-40 truncate sm:inline">{project.name}</span>
        </span>
      ) : null}
    </>
  )
  const shape = 'flex min-h-9 items-center gap-2.5 rounded-md px-2 pointer-coarse:min-h-11'
  return (
    <li>
      {to ? (
        <Link to={to} className={cx(shape, 'transition-colors hover:bg-surface-high/60 focus-visible:outline-2 focus-visible:outline-accent')}>
          {body}
        </Link>
      ) : (
        <div className={shape}>{body}</div>
      )}
    </li>
  )
}
