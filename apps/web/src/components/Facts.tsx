import type { ReactNode } from 'react'
import { cx } from '@solera/ui'

/**
 * Une liste de faits « intitulé : valeur », en deux colonnes : le tiroir d'un arbre,
 * l'installation et le compte d'un CLI.
 *
 * `aligned` fixe la colonne des intitulés à 8 rem, pour qu'une liste qui en suit une
 * autre garde ses valeurs sur la même verticale ; `auto` la laisse au plus long.
 */
export function FactList({
  layout = 'auto',
  className,
  children,
}: {
  layout?: 'auto' | 'aligned'
  className?: string
  children: ReactNode
}) {
  return (
    <dl
      className={cx(
        'grid gap-x-4 gap-y-1.5 text-sm',
        layout === 'aligned' ? 'grid-cols-[8rem_minmax(0,1fr)]' : 'grid-cols-[auto_minmax(0,1fr)]',
        className,
      )}
    >
      {children}
    </dl>
  )
}

/** Une paire de `FactList`. La valeur peut porter un badge ou un lien : elle s'aligne au centre. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-faint">{label}</dt>
      <dd className="flex min-w-0 items-center break-words text-ink">{children}</dd>
    </>
  )
}
