import type { Meta, StoryObj } from '@storybook/react-vite'
import { FolderKanban, Settings } from 'lucide-react'
import { useState } from 'react'
import { IconButton } from '@solera/ui'
import type { ProjectDto } from '@solera/protocol'
import { HeaderBand } from '../HeaderBand'
import { ProjectAvatar } from '../ProjectAvatar'
import { CreateButton, ListBar, ListFilter, ListSearch } from './ListBar'
import { HeaderTabs, PageTitle } from './PageHeader'

const PROJECT = { id: 'solera', name: 'Solera', color: 'oklch(0.6 0.16 150)', image: null, archivedAt: null } as unknown as ProjectDto

type Tab = 'cards' | 'sessions' | 'worktrees' | 'actions'
const TABS: { key: Tab; label: string }[] = [
  { key: 'cards', label: 'Cartes' },
  { key: 'sessions', label: 'Sessions' },
  { key: 'worktrees', label: 'Worktrees' },
  { key: 'actions', label: 'Actions' },
]

const meta = {
  title: "Composants d'application/En-tête et barre de liste",
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "Le gabarit commun des pages (#352). **L'en-tête** : le titre en 16 px semi-gras, son icône ou l'avatar du projet devant ; puis, après un filet, les onglets en 14 px, le courant souligné. **La barre de liste** dessous : 50 px, sans filet ; chercher à gauche (240 px), les filtres rapides en pastilles, et au bout le même bouton de création partout, secondaire, petit, « + Nouveau … ».",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

function ProjectPage() {
  const [tab, setTab] = useState<Tab>('cards')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<string | null>(null)
  const filters = [
    { key: 'asks', label: 'T’attend', count: 2, dot: 'bg-caution' },
    { key: 'live', label: 'Travaille', count: 3, dot: 'animate-pulse bg-accent' },
    { key: 'ready', label: 'Prêtes', count: 4, dot: null },
    { key: 'blocked', label: 'Bloquées', count: 0, dot: null },
  ]
  return (
    <div className="flex flex-col">
      <HeaderBand gutter="place">
        <PageTitle icon={<ProjectAvatar project={PROJECT} className="size-4 shrink-0" />}>{PROJECT.name}</PageTitle>
        <HeaderTabs label="Vues du projet" tabs={TABS} current={tab} onChange={setTab} />
        <span className="flex-1" />
        <IconButton label="Paramètres du projet" size="sm" onClick={() => undefined}><Settings size={15} /></IconButton>
      </HeaderBand>
      <ListBar>
        <ListSearch value={query} onChange={setQuery} placeholder="Chercher, #numéro…" />
        <span className="flex flex-wrap gap-1">
          {filters.map((entry) => (
            <ListFilter key={entry.key} active={filter === entry.key} onClick={() => setFilter(filter === entry.key ? null : entry.key)}>
              {entry.dot && entry.count ? <span className={`size-1.5 rounded-full ${entry.dot}`} /> : null}
              {entry.label} <span className="tabular-nums text-ink-faint">{entry.count}</span>
            </ListFilter>
          ))}
        </span>
        <CreateButton onClick={() => undefined}>Nouvelle carte</CreateButton>
      </ListBar>
    </div>
  )
}

/** Un projet : son avatar et son nom, ses onglets, la barre de la liste des cartes. */
export const Projet: Story = { name: 'Page projet', render: () => <ProjectPage /> }

/** L'accueil Projets : le titre et son icône, sans onglet ; chercher et créer. */
export const Projets: Story = {
  name: 'Accueil Projets',
  render: () => (
    <div className="flex flex-col">
      <HeaderBand gutter="place">
        <PageTitle icon={<FolderKanban size={16} className="shrink-0 text-ink-soft" />}>Projets</PageTitle>
      </HeaderBand>
      <ListBar>
        <ListSearch value="" onChange={() => undefined} placeholder="Chercher un projet…" />
        <CreateButton onClick={() => undefined}>Nouveau projet</CreateButton>
      </ListBar>
    </div>
  ),
}
