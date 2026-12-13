import { Library } from 'lucide-react'
import { useParams, useSearchParams } from 'react-router-dom'
import { HeaderBand } from '../components/HeaderBand'
import { HeaderTabs, PageTitle } from '../components/page/PageHeader'
import { SessionsBrowser } from '../components/sessions/SessionsBrowser'
import { useAllCards } from '../lib/cards'
import { useTranslate, type MessageKey } from '../lib/i18n'
import { useLiveCardStatuses } from '../lib/live-card-statuses'
import { usePortfolioLive } from '../lib/portfolio'
import { ArtifactsPage } from './ArtifactsPage'
import { PortfolioActionsPage } from './PortfolioActionsPage'
import { SchedulesPage } from './SchedulesPage'
import { VaultPage } from './VaultPage'

export type LibraryTab = 'sessions' | 'savoir' | 'actions' | 'artefacts'

/** L'onglet est le dernier segment de l'adresse (`/bibliotheque/:tab`) : ses mots restent français, comme `/cartes`. */
const TABS: { key: LibraryTab; label: MessageKey }[] = [
  { key: 'sessions', label: 'library.tab.sessions' },
  { key: 'savoir', label: 'library.tab.knowledge' },
  { key: 'actions', label: 'library.tab.actions' },
  { key: 'artefacts', label: 'library.tab.artifacts' },
]

function tabOf(value: string | undefined): LibraryTab {
  return TABS.find((entry) => entry.key === value)?.key ?? 'sessions'
}

export const libraryHref = (tab: LibraryTab) => `/bibliotheque/${tab}`

/**
 * La Bibliothèque (#352) : ce qui n'est pas du travail en cours, sous une seule entrée de
 * la colonne. L'en-tête est celui de la page projet ; les onglets reprennent les pages
 * existantes. Actions montre, en attendant leur vue unique (#460), les actions de tous
 * les projets puis les tâches planifiées.
 */
export function LibraryPage() {
  const t = useTranslate()
  const tab = tabOf(useParams().tab)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBand gutter="place">
        <PageTitle icon={<Library size={16} className="shrink-0 text-ink-soft" />}>{t('library.title')}</PageTitle>
        <HeaderTabs label={t('library.title')} tabs={TABS.map((entry) => ({ key: entry.key, label: t(entry.label) }))} current={tab} hrefOf={libraryHref} />
        <span className="flex-1" />
      </HeaderBand>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'savoir' ? (
          <VaultPage />
        ) : tab === 'actions' ? (
          <>
            <PortfolioActionsPage />
            <SchedulesPage />
          </>
        ) : tab === 'artefacts' ? (
          <ArtifactsPage />
        ) : (
          <LibrarySessions />
        )}
      </div>
    </div>
  )
}

/** Les sessions de tous les projets, dans l'interface de l'onglet Sessions d'un projet. `?q=` pose la recherche de départ. */
function LibrarySessions() {
  const [params] = useSearchParams()
  const { projects } = usePortfolioLive()
  const { cards } = useAllCards(projects)
  const statusOf = useLiveCardStatuses(cards)
  return <SessionsBrowser project="all" statusOf={statusOf} initialQuery={params.get('q') ?? ''} />
}
