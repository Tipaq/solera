import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { cx } from '@solera/ui'

/**
 * Le titre d'une page, au gabarit commun (#352) : 16 px semi-gras, à l'encre, l'icône ou
 * l'avatar devant. Projets, un projet, la Bibliothèque le partagent, dans le `HeaderBand`.
 */
export function PageTitle({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <h1 className="flex min-w-0 shrink items-center gap-2 pr-3 text-base font-semibold text-ink">
      {icon}
      <span className="truncate">{children}</span>
    </h1>
  )
}

export interface HeaderTab<K extends string> {
  key: K
  label: string
}

/**
 * Les onglets d'une page, dans son en-tête, comme ceux d'un dépôt GitHub : 14 px, le
 * courant souligné. Un filet les sépare du titre : à gauche on est, à droite on choisit.
 */
export function HeaderTabs<K extends string>({
  label,
  tabs,
  current,
  onChange,
  hrefOf,
}: {
  /** Le nom accessible de la navigation. */
  label: string
  tabs: readonly HeaderTab<K>[]
  current: K
  onChange?: (key: K) => void
  /** Une adresse par onglet : les onglets deviennent des liens (ouvrir dans un onglet, copier). */
  hrefOf?: (key: K) => string
}) {
  return (
    <>
      <span aria-hidden className="mx-2 h-4 w-px shrink-0 bg-line" />
      <nav aria-label={label} className="flex shrink-0 items-stretch gap-1 self-stretch">
        {tabs.map((tab) => {
          const className = cx('relative flex items-center gap-1.5 px-2.5 text-sm transition-colors', current === tab.key ? 'font-medium text-ink' : 'text-ink-soft hover:text-ink')
          const content = (
            <>
              {tab.label}
              {current === tab.key ? <span aria-hidden className="absolute inset-x-1.5 -bottom-px h-0.5 rounded-full bg-ink" /> : null}
            </>
          )
          return hrefOf ? (
            <Link key={tab.key} to={hrefOf(tab.key)} aria-current={current === tab.key ? 'page' : undefined} className={className}>
              {content}
            </Link>
          ) : (
            <button key={tab.key} type="button" onClick={() => onChange?.(tab.key)} aria-current={current === tab.key ? 'page' : undefined} className={className}>
              {content}
            </button>
          )
        })}
      </nav>
    </>
  )
}
