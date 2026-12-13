import type { ReactNode } from 'react'
import { HeaderBand } from '../HeaderBand'

/**
 * La bande d'un lieu : l'icône ou l'avatar, le titre, puis les gestes de la page.
 */
export function PlaceBand({ icon, title, actions }: {
  /** L'avatar du projet, ou l'icône du lieu, dans un créneau de 20 px. */
  icon: ReactNode
  title: string
  actions?: ReactNode
}) {
  return (
    <HeaderBand gutter="place">
      <span data-place-icon className="flex size-5 shrink-0 items-center justify-center">{icon}</span>
      <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
      {actions ? <span className="flex shrink-0 items-center gap-2">{actions}</span> : null}
    </HeaderBand>
  )
}
