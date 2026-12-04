import { EmptyLine } from '@solera/ui'
import { useTranslate } from '../../lib/i18n'
import { CODE_SHOWN, type PortfolioTree } from '../../lib/portfolio-overview'
import { WorktreeLine } from '../code/WorktreeLine'
import { MoreLink, OverviewSection } from '../overview/OverviewSection'

/**
 * « Code en cours » à l'Aperçu du portefeuille (PF-11) : les arbres actifs de tous les
 * projets (`activeTrees`), les douze premiers, le titre comptant tous les autres. Une
 * ligne compacte par arbre, avec son projet, qui ouvre l'arbre dans Travail du projet.
 * « Tout le travail » mène à Travail du portefeuille.
 *
 * Une liste et non le graphe de l'Aperçu d'un projet : le graphe dessine les branches
 * d'**un** dépôt autour de sa base, et douze dépôts mêlés n'en ont pas de commune.
 */
export function PortfolioCode({ trees }: { trees: PortfolioTree[] }) {
  const t = useTranslate()
  return (
    <OverviewSection
      title={t('portfolio.overview.code')}
      count={trees.length}
      more={<MoreLink to="/projects/travail">{t('portfolio.overview.allWork')}</MoreLink>}
    >
      {trees.length === 0 ? (
        <EmptyLine>{t('portfolio.overview.nothingRunning')}</EmptyLine>
      ) : (
        <ul className="flex flex-col">
          {trees.slice(0, CODE_SHOWN).map((tree) => (
            <li key={`${tree.project.id}:${tree.key}`}>
              <WorktreeLine
                tree={tree}
                density="compact"
                project={tree.project}
                open={{ to: `/p/${tree.project.id}/travail?arbre=${encodeURIComponent(tree.key)}` }}
                className="-mx-2 min-h-11 rounded-md px-2 py-1.5 transition-colors hover:bg-surface-high"
              />
            </li>
          ))}
        </ul>
      )}
    </OverviewSection>
  )
}
