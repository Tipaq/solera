import type { ReactNode } from 'react'
import { TooltipButton, cx } from '@solera/ui'
import { useTranslate } from '../../lib/i18n'

/**
 * Un onglet de la rangée de vues d'un panneau droit : celui du Travail (`SidePanel`) et
 * celui du Savoir (`VaultPanel`), qui en avaient chacun leur copie.
 *
 * Pas `Tabs` du design system : la rangée vit dans la bande du haut, où ses onglets sont
 * des pastilles qui se replient à leur icône quand la place manque, et elle mêle des
 * séparateurs et des onglets qui n'existent que selon ce qui est ouvert.
 */
export function PanelTabButton({
  icon,
  label,
  active,
  badge = 0,
  badgeLabel,
  badgeTone = 'accent',
  keepLabel = false,
  fold = 'wide',
  onSelect,
}: {
  icon: ReactNode
  label: string
  active: boolean
  /** Décompte affiché sur l'onglet. Zéro n'affiche rien. */
  badge?: number
  /**
   * Ce que le décompte **dit** au lecteur d'écran. Par défaut, ce qui tourne ; à donner
   * quand « en cours » serait faux — les liens entrants d'une note ne tournent pas.
   */
  badgeLabel?: string
  /** En `caution`, le décompte dit que quelqu'un attend ; en `running`, comme dans la
      rangée d'un lieu, que quelque chose tourne tout seul. */
  badgeTone?: 'accent' | 'caution' | 'running'
  /** Garde son nom à l'étroit quand il est actif : le cas du panneau qui recouvre. */
  keepLabel?: boolean
  /** La largeur de rangée sous laquelle les noms tombent : `wide` pour une rangée qui
      compte jusqu'à neuf vues, `narrow` pour une de quatre. */
  fold?: 'wide' | 'narrow'
  onSelect: () => void
}) {
  const t = useTranslate()
  return (
    <TooltipButton
      type="button"
      onClick={onSelect}
      aria-pressed={active}
      // Le nom reste porté par le bouton même quand il n'est plus écrit : une icône
      // seule ne dit pas ce qu'elle ouvre, ni à l'œil ni à un lecteur d'écran.
      aria-label={badge > 0 ? (badgeLabel ?? t('panel.tab.badge', { label, count: badge })) : label}
      title={label}
      className={cx(
        'flex h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors md:h-8 md:min-w-0 pointer-coarse:h-11 pointer-coarse:min-w-11',
        active ? 'bg-accent-wash text-ink' : 'text-ink-faint hover:text-ink',
      )}
    >
      <span className="shrink-0">{icon}</span>
      {/* Jamais cachés par principe : ils tombent quand la place manque, et tous à la
          fois, pour que la rangée ne change pas de forme à chaque choix. */}
      <span
        className={cx(
          keepLabel && active ? null : fold === 'wide' ? '@max-[38rem]:hidden' : '@max-[30rem]:hidden',
        )}
      >
        {label}
      </span>
      {/* Le décompte, lui, ne se replie jamais : c'est ce qui signale une activité
          dont on ne verrait sinon aucune trace, l'onglet étant fermé. */}
      {badge > 0 ? (
        <span
          className={cx(
            'flex size-4 shrink-0 items-center justify-center rounded-full text-micro font-semibold',
            badgeTone === 'caution'
              ? 'bg-caution/12 text-caution'
              : badgeTone === 'running'
                ? 'bg-positive/12 text-positive'
                : 'bg-accent text-accent-ink',
          )}
        >
          {badge}
        </span>
      ) : null}
    </TooltipButton>
  )
}
