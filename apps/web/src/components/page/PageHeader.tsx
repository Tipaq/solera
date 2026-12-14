import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { cx } from '@solera/ui'
import { HeaderBand } from '../HeaderBand'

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

export interface HeaderTabsProps<K extends string> {
  /** Le nom accessible de la navigation. */
  label: string
  tabs: readonly HeaderTab<K>[]
  current: K
  onChange?: (key: K) => void
  /** Une adresse par onglet : les onglets deviennent des liens (ouvrir dans un onglet, copier). */
  hrefOf?: (key: K) => string
}

/**
 * L'en-tête d'une page (#352) : le titre, les onglets, et au bout les actions de la page.
 *
 * Sur grand écran, tout tient dans la bande. Au téléphone, titre, onglets et actions n'y
 * tiennent pas ensemble (#473) : la bande garde le titre et les actions, et les onglets
 * passent sur une rangée à eux, juste dessous, qui défile de côté s'il le faut.
 */
export function PageHeader<K extends string>({ icon, title, tabs, actions }: { icon?: ReactNode; title: ReactNode; tabs?: HeaderTabsProps<K>; actions?: ReactNode }) {
  return (
    <>
      <HeaderBand gutter="place">
        <PageTitle icon={icon}>{title}</PageTitle>
        {tabs ? (
          <span className="hidden gap-2 self-stretch md:flex">
            <span aria-hidden className="mx-2 h-4 w-px shrink-0 self-center bg-line" />
            <HeaderTabs {...tabs} />
          </span>
        ) : null}
        <span className="flex-1" />
        {actions ? <span className="flex shrink-0 items-center gap-1">{actions}</span> : null}
      </HeaderBand>
      {/* `px-1.5` : le texte du premier onglet (`px-2.5`) part sur la gouttière de 16 px. */}
      {tabs ? (
        <div className="flex h-10 shrink-0 overflow-x-auto border-b border-line px-1.5 md:hidden">
          <HeaderTabs {...tabs} />
        </div>
      ) : null}
    </>
  )
}

/**
 * Les onglets d'une page, comme ceux d'un dépôt GitHub : 14 px, le courant souligné. Un
 * filet les sépare du titre : à gauche on est, à droite on choisit.
 */
function HeaderTabs<K extends string>({ label, tabs, current, onChange, hrefOf }: HeaderTabsProps<K>) {
  return (
    <nav aria-label={label} className="flex shrink-0 items-stretch gap-1 self-stretch">
      {tabs.map((tab) => {
        const className = cx('relative flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-sm transition-colors', current === tab.key ? 'font-medium text-ink' : 'text-ink-soft hover:text-ink')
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
  )
}
