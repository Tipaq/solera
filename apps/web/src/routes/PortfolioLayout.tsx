import { FlaskConical, Flag, FolderKanban, Layers, Plus, SquareKanban, Target, Zap } from 'lucide-react'
import { useMemo } from 'react'
import { Outlet, useNavigate } from 'react-router-dom'
import { Button } from '@solera/ui'
import { PortfolioCardSheetHost } from '../components/cards/PortfolioCardSheetHost'
import { PlaceShell, type PlaceTab } from '../components/places/PlaceShell'
import { actionsTabBadge } from '../lib/actions-tab'
import { useActionsStatus } from '../lib/automations-query'
import { useAllCards } from '../lib/cards'
import { useTranslate, pluralOf } from '../lib/i18n'
import { openLeafCount } from '../lib/place'
import { usePortfolioAskingCount } from '../lib/portfolio'
import { useProjects } from '../lib/projects'
import { openSettings } from '../lib/settings-dialog'

/**
 * La coque du portefeuille : la même qu'un projet (`PlaceShell`), **un cran au-dessus**
 * (`coque.md` PF-1 à PF-4).
 *
 * La bande porte un seul geste, « + Projet », le même sur toutes les vues ; une
 * conversation se lance depuis la barre latérale. La rangée ne porte que des vues —
 * Aperçu, Travail, Tableau, Jalons, Actions —, avec la règle des comptes d'un projet :
 * gris pour un inventaire (Tableau). Pas d'onglet Réglages de projet : au bout, ceux de
 * l'instance, qui s'ouvrent en fenêtre.
 *
 * Travail porte le compte ambre de ce qui te demande quelque chose, dans tous les
 * projets ; Actions, celui d'un projet pris sur tous (ACT-2) : ambre « à relire »
 * d'abord, sinon vert « en marche ».
 *
 * La fiche d'une carte s'ouvre sur place, par-dessus la vue (`?fiche=<projet>:<N>`) :
 * son hôte est posé ici, une fois pour toutes les vues.
 */
export function PortfolioLayout() {
  const navigate = useNavigate()
  const t = useTranslate()

  const { data: projects } = useProjects()
  const visible = useMemo(() => (projects ?? []).filter((project) => !project.archivedAt), [projects])
  const { cards } = useAllCards(visible)
  const open = openLeafCount(cards)
  const asking = usePortfolioAskingCount()
  const actions = actionsTabBadge(useActionsStatus(null))

  const tabs: PlaceTab[] = [
    { to: '/projects', end: true, label: t('project.view.overview'), icon: <Target size={15} /> },
    {
      to: '/projects/travail',
      label: t('project.view.travail'),
      icon: <Layers size={15} />,
      count: asking,
      tone: 'caution',
      countTitle: t(`place.count.asking.${pluralOf(asking)}`, { count: asking }),
    },
    {
      to: '/projects/board',
      label: t('project.board.title'),
      icon: <SquareKanban size={15} />,
      count: open,
      countTitle: t(`place.count.openCards.${pluralOf(open)}`, { count: open }),
    },
    { to: '/projects/timeline', label: t('project.view.timeline'), icon: <Flag size={15} /> },
    // PROTOTYPE JETABLE (#352).
    { to: '/projects/prototype', label: 'Prototype', icon: <FlaskConical size={15} /> },
    {
      to: '/projects/actions',
      label: t('project.view.actions'),
      icon: <Zap size={15} />,
      ...(actions ? { count: actions.count, tone: actions.tone, countTitle: t(actions.countTitle, { count: actions.count }) } : {}),
    },
  ]

  return (
    <PlaceShell
      icon={<FolderKanban size={16} className="shrink-0 text-ink-faint" />}
      title={t('place.projects.title')}
      label={t('portfolio.views')}
      tabs={tabs}
      settings={{ onOpen: () => openSettings(), label: t('place.settings.instance') }}
      actions={
        <Button size="sm" aria-label={t('portfolio.action.newProjectLabel')} icon={<Plus size={16} />} onClick={() => navigate('/projects/new')}>
          <span className="hidden sm:inline">{t('portfolio.action.newProject')}</span>
        </Button>
      }
    >
      <Outlet />
      <PortfolioCardSheetHost />
    </PlaceShell>
  )
}
