import { ChevronRight, FolderKanban } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { cx } from '@solera/ui'
import { HeaderBand } from '../components/HeaderBand'
import { CreateButton, ListBar, ListSearch } from '../components/page/ListBar'
import { PageTitle } from '../components/page/PageHeader'
import { ProjectPip } from '../components/places/ProjectPip'
import { ProjectSummaryCard } from '../components/portfolio/ProjectSummaryCard'
import { flattenTree } from '../lib/card-tree'
import { useAllCards } from '../lib/cards'
import { codeSessionOf } from '../lib/code-data'
import { conversationPath } from '../lib/conversation-route'
import { useTranslate } from '../lib/i18n'
import { useJournal } from '../lib/journal'
import { usePortfolioActiveMilestones } from '../lib/milestones'
import { usePortfolioLive } from '../lib/portfolio'
import { projectSummaries } from '../lib/portfolio-overview'
import { useCardTree } from '../lib/use-card-tree'

/**
 * L'accueil des projets (`/cartes`, #352) : une carte par projet, un clic entre dans le
 * projet ; dessous, les sessions qui tournent ou t'attendent, partout.
 */
export function ProjectsHomePage() {
  const t = useTranslate()
  const { roots } = useCardTree({ showDone: false })
  const { projects: visible, live } = usePortfolioLive()
  const runsByProject = usePortfolioActiveMilestones()
  const runs = useMemo(() => [...runsByProject.values()].flat(), [runsByProject])
  const { cards } = useAllCards(visible)
  const { data: journal } = useJournal(undefined)
  const summaries = useMemo(
    () =>
      projectSummaries({
        projects: visible,
        cards,
        runs,
        sessions: live.map(codeSessionOf).flatMap((session) => (session.projectId ? [{ projectId: session.projectId, tone: session.tone }] : [])),
        events: journal?.entries ?? [],
      }),
    [visible, cards, runs, live, journal],
  )
  const navigate = useNavigate()
  const [query, setQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const moving = flattenTree(roots)
    .filter((node) => node.card && node.children.length === 0)
    .flatMap((node) => node.live.map((session) => ({ node, session })))
  return (
    <div className="h-full overflow-auto">
      <div className="flex flex-col pb-24">
        <HeaderBand gutter="place">
          <PageTitle icon={<FolderKanban size={16} className="shrink-0 text-ink-soft" />}>{t('projectsHome.title')}</PageTitle>
        </HeaderBand>
        <ListBar>
          <ListSearch value={query} onChange={setQuery} placeholder={t('projectsHome.search')} />
          <CreateButton onClick={() => navigate('/projects/new')}>{t('projectsHome.new')}</CreateButton>
        </ListBar>
        <div className="flex min-w-0 flex-col gap-6 px-3 py-4 md:px-5">
          <section className="flex flex-col gap-2">
            <h2 className="text-sm font-semibold text-ink">{t('projectsHome.projects')} <span className="font-normal text-ink-faint">{summaries.length}</span></h2>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {summaries
                .filter((summary) => !needle || summary.project.name.toLowerCase().includes(needle))
                .map((summary) => <ProjectSummaryCard key={summary.project.id} summary={summary} />)}
            </div>
          </section>
          <section className="flex flex-col gap-1.5">
            <h2 className="text-sm font-semibold text-ink">{t('projectsHome.sessions')} {moving.length ? <span className="font-normal text-ink-faint">{moving.length}</span> : null}</h2>
            {moving.length ? (
              <ul className="flex flex-col gap-1.5">
                {moving.map(({ node, session }) => (
                  <li key={session.id}>
                    <Link to={conversationPath({ id: session.id, projectId: node.project.id })} className="group/session flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas px-3 py-2 transition hover:bg-accent-wash/50">
                      <ProjectPip project={node.project} plain className="shrink-0 text-xs text-ink-faint" />
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{session.title}</span>
                      <span className={cx('shrink-0 rounded px-1.5 py-px text-xs font-medium', session.status === 'awaiting_input' ? 'bg-caution/15 text-caution' : 'bg-accent/15 text-accent')}>
                        {t(session.status === 'awaiting_input' ? 'projectsHome.session.awaiting' : 'projectsHome.session.running')}
                      </span>
                      <ChevronRight size={15} className="shrink-0 text-ink-faint group-hover/session:text-accent" />
                    </Link>
                  </li>
                ))}
              </ul>
            ) : <span className="text-sm text-ink-faint">{t('projectsHome.sessions.none')}</span>}
          </section>
        </div>
      </div>
    </div>
  )
}
