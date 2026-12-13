import { Settings } from 'lucide-react'
import { useMemo } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { IconButton } from '@solera/ui'
import { ActionsView } from '../../components/automations/ActionsView'
import { HeaderBand } from '../../components/HeaderBand'
import { HeaderTabs, PageTitle } from '../../components/page/PageHeader'
import { ProjectAvatar } from '../../components/ProjectAvatar'
import { PanelHost } from '../../components/shell/PanelHost'
import { SessionsBrowser } from '../../components/sessions/SessionsBrowser'
import { WorktreesBrowser } from '../../components/worktrees/WorktreesBrowser'
import { useParamWriter } from '../../lib/address'
import { projectKey } from '../../lib/card-tree'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import { usePortfolioLive } from '../../lib/portfolio'
import { useCardTree } from '../../lib/use-card-tree'
import { CardsTab } from './CardsTab'

export type ProjectTab = 'cards' | 'sessions' | 'worktrees' | 'actions'

const TABS: { key: ProjectTab; label: MessageKey }[] = [
  { key: 'cards', label: 'projectPage.tab.cards' },
  { key: 'sessions', label: 'projectPage.tab.sessions' },
  { key: 'worktrees', label: 'projectPage.tab.worktrees' },
  { key: 'actions', label: 'projectPage.tab.actions' },
]

/** L'onglet courant, dans l'adresse : `?onglet=`, pour ne pas croiser le `?vue=` de la page Actions. */
function tabOf(value: string | null): ProjectTab {
  return value === 'sessions' || value === 'worktrees' || value === 'actions' ? value : 'cards'
}

/**
 * La page d'un projet (`/cartes/:id`, #352) : son nom, ses onglets comme ceux d'un dépôt
 * GitHub (une seule nature d'objet à la fois), et ses Paramètres au bout de la bande.
 */
export function ProjectPage() {
  const t = useTranslate()
  const navigate = useNavigate()
  const { projectId } = useParams()
  const { projects } = usePortfolioLive()
  const tree = useCardTree({ showDone: true })
  const [params] = useSearchParams()
  const writeParams = useParamWriter()
  const tab = tabOf(params.get('onglet'))
  const project = projects.find((entry) => entry.id === projectId)
  // Les cartes terminées ou abandonnées : leurs arbres encore là sont orphelins de fait.
  const closedCards = useMemo(
    () => new Set([...tree.index.byKey.values()].flatMap((entry) => (entry.card && (entry.card.column === 'done' || entry.card.column === 'abandoned') ? [entry.card.id] : []))),
    [tree.index],
  )
  if (!project) return null
  const node = tree.index.byKey.get(projectKey(project.id)) ?? null

  const setTab = (next: ProjectTab) =>
    writeParams(
      (copy) => {
        if (next === 'cards') copy.delete('onglet')
        else copy.set('onglet', next)
      },
      { replace: true },
    )

  return (
    // `relative` : le panneau du projet se pose par-dessus la page, hors de son défilement.
    <div className="relative h-full">
      <div className="h-full overflow-auto">
        <div className="flex flex-col pb-24">
          <HeaderBand gutter="place">
            <PageTitle icon={<ProjectAvatar project={project} className="size-4 shrink-0" />}>{project.name}</PageTitle>
            <HeaderTabs label={t('projectPage.tabs')} tabs={TABS.map((entry) => ({ key: entry.key, label: t(entry.label) }))} current={tab} onChange={setTab} />
            <span className="flex-1" />
            <span className="flex shrink-0 items-center gap-1">
              <IconButton label={t('projectPage.settings')} size="sm" onClick={() => navigate(`/cartes/${project.id}/reglages`)}>
                <Settings size={15} />
              </IconButton>
            </span>
          </HeaderBand>
          {/* Une remise à zéro par projet : recherche et filtres ne passent pas d'un projet à l'autre. */}
          {tab === 'actions' ? (
            <ActionsView scope={{ projectId: project.id }} />
          ) : tab === 'sessions' ? (
            <SessionsBrowser key={project.id} project={project} statusOf={tree.statusOf} />
          ) : tab === 'worktrees' ? (
            <WorktreesBrowser key={project.id} project={project} statusOf={tree.statusOf} closedCards={closedCards} />
          ) : (
            <CardsTab key={project.id} project={project} node={node} tree={tree} />
          )}
        </div>
      </div>
      {/* Le panneau du projet, qu'un fichier ouvert depuis la palette appelle (#462).
          L'onglet Actions (`ActionsView`) monte déjà le sien. */}
      {tab === 'actions' ? null : <PanelHost projectId={project.id} />}
    </div>
  )
}
