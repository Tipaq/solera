import { PanelLeftClose, X } from 'lucide-react'
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import { useAllConversations } from '../../lib/conversations'
import { useRefreshLists, useStatusFeed } from '../../lib/conversation-status'
import { useTranslate } from '../../lib/i18n'
import { useArchivedProjects, useProjects } from '../../lib/projects'
import { useSessionsListPrefs } from '../../lib/sessions-list'
import { useMediaQuery } from '../../lib/viewport'
import { HeaderBand } from '../HeaderBand'
import { Logo } from '../Logo'
import { PullToRefresh } from '../PullToRefresh'
import { SidebarActivity } from '../SidebarActivity'
import { AccountMenu } from './AccountMenu'
import { SessionsList, SidebarNav } from './SessionsList'
import { IconButton } from '@solera/ui'

/** Le raccourci porte la touche que la plateforme utilise réellement. */
const SEARCH_HINT = navigator.userAgent.includes('Mac') ? '⌘ K' : 'Ctrl K'

/**
 * La colonne de gauche (#352).
 *
 * De haut en bas : logo et repli, fixes · puis un seul bloc qui défile : les quatre
 * entrées (Nouvelle session, Rechercher, Projets, Bibliothèque), l'Activité (ce qui
 * tourne et ce qui t'attend), les épinglées et la liste « Sessions » · le compte en une
 * ligne, fixe. La colonne garde la même forme quelle que soit la page ouverte.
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
  const wide = useMediaQuery('(min-width: 48rem)')
  const { data: projects } = useProjects()
  const { data: conversations } = useAllConversations()
  const { focus } = useSessionsListPrefs()
  // Une session restée dans un projet archivé : il faut ce projet pour nommer son groupe.
  const orphans = useMemo(() => {
    if (!projects || !conversations) return false
    const known = new Set(projects.map((project) => project.id))
    return conversations.some((entry) => entry.projectId && !known.has(entry.projectId))
  }, [projects, conversations])
  const { data: archived } = useArchivedProjects(orphans)
  const allProjects = useMemo(() => [...(projects ?? []), ...(archived ?? [])], [projects, archived])
  const scroller = useRef<HTMLDivElement>(null)
  useStatusFeed()
  const { refreshing, refresh } = useRefreshLists()

  // Les tirs planifiés ne comptent pas dans l'activité : une tâche qui tourne toute
  // seule n'est pas une session qu'on suit.
  const attended = useMemo(
    () => (conversations ?? []).filter((entry) => !entry.scheduleId),
    [conversations],
  )

  return (
    <div className="flex h-full flex-col">
      {/* La bande réserve la même gouttière de barre que le bloc qui défile, quelle que
          soit la largeur de la barre sur la plateforme : son bord droit utile est celui
          des lignes. Le bouton de repli en `sm` (28 px), avec les 12 px de la bande, se
          centre à 26 px de ce bord, comme le ⋯ d'une ligne (conteneur 8 + ligne 4 + 14).
          Au doigt, le × en 44 px touche les 8 px du bord : il est sur la colonne de
          droite du téléphone, celle des ⋯ de 44 px (8 + 22 = 30). */}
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

      {/* Un seul bloc qui défile, comme la colonne de Claude : entrées, Activité, puis les
          sessions. La gouttière de la barre est réservée : rien ne se décale quand elle
          paraît. `SidebarActivity` et la liste « Sessions » mesurent ce bloc par
          `data-sidebar-scroll` pour fixer leur part de la hauteur. */}
      <div
        ref={scroller}
        data-sidebar-scroll
        className="relative min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
      >
        <PullToRefresh target={scroller} refreshing={refreshing} onRefresh={refresh} />
        <SidebarNav onSearch={onSearch} onNavigate={stableNavigate} searchHint={SEARCH_HINT} />

        {/* Toujours là, même l'Activité éteinte : ce qui t'attend ne se retire pas. Au
            doigt, son en-tête seul. */}
        <SidebarActivity
          conversations={attended}
          projects={projects}
          onNavigate={stableNavigate}
          coarse={!wide}
          // En projet seul, ses demandes passent devant dans chaque rang.
          focus={focus ?? undefined}
        />

        <SessionsList conversations={conversations ?? []} projects={allProjects} onNavigate={stableNavigate} />
      </div>

      <AccountMenu onNavigate={stableNavigate} />
    </div>
  )
}
