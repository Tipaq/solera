import { FolderPlus, PanelLeftClose, Plus, Search, X } from 'lucide-react'
import { PlaceCards } from './PlaceCards'
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import type { ConversationDto } from '@solera/protocol'
import { useAllConversations } from '../../lib/conversations'
import { useRefreshLists, useStatusFeed } from '../../lib/conversation-status'
import { useDisplaySettings, useProjectFocus, useSessionLimit } from '../../lib/display-settings'
import { useTranslate } from '../../lib/i18n'
import { useProjects, useReorderProjects } from '../../lib/projects'
import { unreadNow } from '../../lib/reads'
import { useSchedules } from '../../lib/schedules'
import { useSidebarPlace, type Place } from '../../lib/sidebar'
import { useVaultState } from '../../lib/vault'
import { useMediaQuery } from '../../lib/viewport'
import { HeaderBand } from '../HeaderBand'
import { Logo } from '../Logo'
import { PullToRefresh } from '../PullToRefresh'
import { SidebarActivity } from '../SidebarActivity'
import { AccountMenu } from './AccountMenu'
import { SidebarFitBudget, useFitBudget } from './fit-budget'
import { PlaceKnowledge } from './PlaceKnowledge'
import { PlacePlanned } from './PlacePlanned'
import { PlaceProjects, useFocusFollowsConversation } from './PlaceProjects'
import { PlaceThreads } from './PlaceThreads'
import { PLACE_ICONS, PLACE_LABELS, SidebarPlaces, type PlaceSpec } from './SidebarPlaces'
import { cx, IconButton } from '@solera/ui'

const EMPTY: ConversationDto[] = []

/** Le raccourci porte la touche que la plateforme utilise réellement. */
const SEARCH_HINT = navigator.userAgent.includes('Mac') ? '⌘ K' : 'Ctrl K'

/**
 * La colonne de gauche.
 *
 * De haut en bas, et **toujours visible** : logo et repli · *Rechercher* ·
 * *Nouvelle conversation* · puis un seul bloc qui défile : la liste verticale des lieux,
 * l'Activité, ce qui t'attend en tête (#121), et la zone basse du lieu · le compte en
 * une ligne.
 *
 * Combien de sessions chaque liste montre suit le réglage « Sessions dans la sidebar » :
 * en « Ajuster à la hauteur », la colonne le mesure pour ne pas défiler.
 */
export function Sidebar({
  onNavigate,
  onClose,
  onCollapse,
  onSearch,
}: {
  onNavigate: () => void
  onClose: () => void
  onCollapse: () => void
  onSearch: () => void
}) {
  // La coque passe une fonction neuve à chaque rendu. Les lignes de la colonne sont
  // mémoïsées : elles reçoivent une fonction stable, qui appelle toujours la dernière.
  const latestNavigate = useRef(onNavigate)
  useLayoutEffect(() => {
    latestNavigate.current = onNavigate
  })
  const stableNavigate = useCallback(() => latestNavigate.current(), [])
  const t = useTranslate()
  const navigate = useNavigate()
  const wide = useMediaQuery('(min-width: 48rem)')
  const display = useDisplaySettings()
  const requested = useSidebarPlace()
  const focus = useProjectFocus()
  const { data: projects } = useProjects()
  const { data: conversations } = useAllConversations()
  const { data: schedules } = useSchedules()
  // L'état du vault ne se demande que si le lieu est affiché : une instance qui ne
  // prend pas de notes n'a pas à interroger un index qu'elle n'a pas.
  const { data: vaultState } = useVaultState(display.knowledge)
  const reorderProjects = useReorderProjects()
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // « Ajuster à la hauteur » ne se mesure qu'au large : au téléphone, il vaut 10.
  const fit = useSessionLimit() === 'fit' && wide
  const { budget: fitBudget, activityCollapsed } = useFitBudget(scroller, content, fit)
  useStatusFeed()
  useFocusFollowsConversation(conversations ?? EMPTY)
  const { refreshing, refresh } = useRefreshLists()

  // Les tirs planifiés ne comptent pas dans l'activité : une tâche qui tourne toute
  // seule n'est pas une session qu'on suit, et le lieu *Planifiées* dit déjà où elle en
  // est. Leurs fils se lisent sur la page de planification du projet, pas ici.
  const attended = useMemo(
    () => (conversations ?? []).filter((entry) => !entry.scheduleId),
    [conversations],
  )
  const threads = useMemo(
    () => attended.filter((entry) => !entry.archivedAt),
    [attended],
  )

  const places: PlaceSpec[] = [
    {
      id: 'threads',
      label: PLACE_LABELS.threads,
      icon: PLACE_ICONS.threads,
      page: '/sessions',
      count: threads.length,
    },
    {
      id: 'projects',
      label: PLACE_LABELS.projects,
      icon: PLACE_ICONS.projects,
      page: '/projects',
      count: null,
      dot: threads.some((entry) => unreadNow(entry)),
      // Créer un projet demandait de dérouler toute la zone basse jusqu'à sa dernière
      // ligne ; passé une dizaine de projets, c'est loin. Le raccourci la double ici,
      // sans la remplacer : la ligne du bas reste la voie visible au doigt.
      action: { page: '/projects/new', icon: FolderPlus, label: 'shell.places.newProject' },
    },
    // PROTOTYPE JETABLE (#352) : l'arbre des cartes, en option.
    { id: 'cards' as Place, label: PLACE_LABELS.cards, icon: PLACE_ICONS.cards, page: '/cartes', count: null },
    // Le compte d'un lieu dit ce qui **réclame**, et le Savoir n'a rien de tel à dire
    // tant que la boîte des agents n'existe pas : les ébauches et les orphelines sont
    // du rangement, pas une sollicitation. La colonne les compte, le lieu non.
    ...(display.knowledge
      ? [{
        id: 'knowledge' as Place,
        label: PLACE_LABELS.knowledge,
        icon: PLACE_ICONS.knowledge,
        page: '/vault',
        count: null,
      }]
      : []),
    ...(display.schedules
      ? [{
        id: 'planned' as Place,
        label: PLACE_LABELS.planned,
        icon: PLACE_ICONS.planned,
        page: '/schedules',
        count: (schedules ?? []).length,
      }]
      : []),
  ]

  // Un lieu retiré de l'affichage n'a plus de ligne à surligner : la zone basse
  // retombe sur *Fils* plutôt que de montrer un lieu que la colonne ne nomme pas.
  const place = places.some((entry) => entry.id === requested) ? requested : 'threads'

  return (
    <div className="flex h-full flex-col">
      {/* La bande réserve la même gouttière de barre que le bloc qui défile, quelle que
          soit la largeur de la barre sur la plateforme : son bord droit utile est celui
          des lignes. Le bouton de repli en `sm` (28 px), avec les 12 px de la bande, se
          centre à 26 px de ce bord, comme le ⋯ d'un projet (conteneur 8 + ligne 4 + 14).
          Au doigt, le × en 44 px touche les 8 px du bord : il est sur la colonne de
          droite du téléphone, celle des ⋯ et des chevrons de 44 px (8 + 22 = 30). */}
      <HeaderBand zone="nav" className="overflow-y-hidden pl-4 [scrollbar-gutter:stable] pointer-coarse:pr-2">
        <Logo size={20} className="text-accent" />
        <span className="text-heading font-semibold tracking-tight">Solera</span>
        {/* Enveloppes plutôt que `hidden` sur le bouton : `IconButton` pose déjà un
            `inline-flex`, et entre deux utilitaires de display c'est l'ordre du CSS
            généré qui tranche, pas celui de la chaîne de classes. */}
        <span className="ml-auto md:hidden">
          <IconButton label={t('shell.nav.close')} size="sm" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </span>
        <span className="ml-auto hidden md:block">
          <IconButton label={t('shell.nav.collapse')} size="sm" onClick={onCollapse}>
            <PanelLeftClose size={16} />
          </IconButton>
        </span>
      </HeaderBand>

      {/* Un filet sépare les deux gestes des lieux. Seul ajout du 2026-10-15 au haut de
          la colonne : *Rechercher* et *Nouvelle conversation* restent les deux boutons
          sobres d'avant, mais rien ne disait qu'ils ne sont pas eux-mêmes des lieux. */}
      <div className="shrink-0 overflow-y-hidden border-b border-line px-2 py-1.5 [scrollbar-gutter:stable]">
        {/* Optionnelle et masquée par défaut (#369) : Ctrl K ouvre la même palette. Mais
            le raccourci n'existe pas au doigt, et sans cette entrée la recherche serait
            inatteignable depuis un téléphone : là, elle reste quel que soit le réglage. */}
        <button
          type="button"
          onClick={onSearch}
          className={cx(
            display.searchEntry ? 'flex' : 'hidden pointer-coarse:flex',
            'h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-ink-soft transition-colors hover:bg-surface-high hover:text-ink md:h-9 pointer-coarse:h-11',
          )}
        >
          <Search size={16} className="shrink-0" />
          <span className="flex-1">{t('shell.search')}</span>
          <kbd className="hidden shrink-0 rounded border border-line px-1 text-micro text-ink-faint md:block">
            {SEARCH_HINT}
          </kbd>
        </button>

        {/* Sobre, sans pastille ni chevron, et **sans projet** : un fil neuf n'appartient
            à rien, sa destination se choisit sur sa page. Il retombait sur le dernier
            projet visité, faute de fils libres dans la branche qui l'a écrit — et sur la
            page de création de projet quand il n'y en avait aucun, c'est-à-dire que le
            geste le plus fréquent de l'application ouvrait un formulaire. */}
        <button
          type="button"
          onClick={() => {
            onNavigate()
            navigate('/c/new')
          }}
          className="flex h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-ink-soft transition-colors hover:bg-surface-high hover:text-ink md:h-9 pointer-coarse:h-11"
        >
          <Plus size={16} className="shrink-0" />
          <span className="flex-1">{t('shell.conversation.new')}</span>
        </button>
      </div>

      {/* Un seul bloc qui défile, comme la colonne de Claude : lieux, Activité, puis le
          contenu du lieu. Seuls la bande, le bloc du haut et le compte restent fixes —
          des lieux et une Activité fixes au-dessus laissaient aux sessions ce qui restait
          de la hauteur, et rien sur un petit écran. La gouttière de la barre est
          réservée : rien ne se décale quand elle paraît, les compteurs de droite restent
          sur la verticale du `Ctrl K`. `SidebarActivity` mesure ce bloc par
          `data-sidebar-scroll` pour fixer sa part de la hauteur. */}
      <div
        ref={scroller}
        data-sidebar-scroll
        className="relative min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
      >
        <PullToRefresh target={scroller} refreshing={refreshing} onRefresh={refresh} />
        <SidebarFitBudget.Provider value={fit ? fitBudget : null}>
          {/* Ce que la mesure compare à la hauteur du bloc : tout son contenu. */}
          <div ref={content}>
            <SidebarPlaces places={places} current={place} onNavigate={stableNavigate} />

            {/* Toujours là, même l'Activité éteinte : ce qui t'attend ne se retire pas.
                En « Ajuster à la hauteur », elle se réduit à son en-tête — le rendu du
                téléphone — quand moins de 5 sessions tiendraient sous elle. */}
            <SidebarActivity
              conversations={attended}
              projects={projects}
              onNavigate={stableNavigate}
              coarse={!wide || activityCollapsed}
              // En mode projet (#51), ses demandes passent devant dans chaque rang (Q15).
              focus={place === 'projects' ? focus : undefined}
            />

            {place === 'projects' ? (
              <PlaceProjects
                projects={projects ?? []}
                conversations={conversations ?? []}
                onNavigate={stableNavigate}
                onReorder={(ids) => reorderProjects.mutate(ids)}
              />
            ) : place === 'cards' ? (
              <PlaceCards projects={projects ?? []} onNavigate={stableNavigate} />
            ) : place === 'knowledge' ? (
              <PlaceKnowledge state={vaultState} onNavigate={stableNavigate} />
            ) : place === 'planned' ? (
              <PlacePlanned tasks={schedules ?? []} projects={projects ?? []} onNavigate={stableNavigate} />
            ) : (
              <PlaceThreads conversations={threads} projects={projects ?? []} onNavigate={stableNavigate} />
            )}
          </div>
        </SidebarFitBudget.Provider>
      </div>

      <AccountMenu onNavigate={stableNavigate} />
    </div>
  )
}
