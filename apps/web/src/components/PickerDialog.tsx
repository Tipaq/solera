import { useState, type ReactNode } from 'react'
import { cx, EmptyLine, Modal } from '@solera/ui'
import { SearchLine } from './SearchLine'

/**
 * Choisir une chose dans une liste : un titre, un champ de recherche, la liste qui y
 * répond, et ce que l'appelant ajoute dessous (des gestes de repli). Le sélecteur de
 * projet du rangement d'une session et celui de carte en sont deux usages (#352).
 */
export function PickerDialog<T>({
  title,
  items,
  keyOf,
  labelOf,
  iconOf,
  hintOf,
  searchOf = labelOf,
  open,
  onOpenChange,
  onPick,
  placeholder,
  empty,
  footer,
}: {
  title: string
  items: readonly T[]
  keyOf: (item: T) => string
  labelOf: (item: T) => string
  iconOf?: (item: T) => ReactNode
  /** Un repère à droite du libellé (un numéro, un état). */
  hintOf?: (item: T) => ReactNode
  /** Le texte où cherche le champ ; le libellé par défaut. */
  searchOf?: (item: T) => string
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (item: T) => void
  placeholder: string
  empty: string
  footer?: ReactNode
}) {
  const [query, setQuery] = useState('')
  const needle = query.trim().toLocaleLowerCase().replace(/^#/, '')
  const matches = needle ? items.filter((item) => searchOf(item).toLocaleLowerCase().includes(needle)) : items

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) setQuery('')
        onOpenChange(next)
      }}
      title={title}
      titleClassName="border-b border-line px-4 py-3 text-sm font-medium pt-safe"
      aria-describedby={undefined}
      className={cx(
        'surface fixed z-50 flex flex-col overflow-hidden border-line shadow-pop',
        'inset-0 border-0',
        'sm:inset-auto sm:top-24 sm:left-1/2 sm:max-h-[70dvh] sm:w-[min(28rem,92vw)]',
        'sm:-translate-x-1/2 sm:rounded-xl sm:border',
      )}
    >
      <SearchLine autoFocus value={query} onChange={(event) => setQuery(event.target.value)} label={placeholder} placeholder={placeholder} />

      <div className={cx('min-h-0 flex-1 overflow-y-auto p-1', !footer && 'pb-safe')}>
        {matches.map((item) => (
          <PickerRow key={keyOf(item)} icon={iconOf?.(item)} hint={hintOf?.(item)} onClick={() => onPick(item)}>
            {labelOf(item)}
          </PickerRow>
        ))}
        {matches.length === 0 ? <EmptyLine className="justify-center px-2.5 py-6">{empty}</EmptyLine> : null}
      </div>

      {footer ? <div className="shrink-0 border-t border-line p-1 pb-safe">{footer}</div> : null}
    </Modal>
  )
}

export function PickerRow({
  icon,
  hint,
  disabled = false,
  onClick,
  children,
}: {
  icon?: ReactNode
  hint?: ReactNode
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex min-h-11 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-sm text-ink-soft hover:bg-surface-high hover:text-ink disabled:pointer-events-none disabled:opacity-50"
    >
      <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint ? <span className="shrink-0 text-xs text-ink-faint tabular-nums">{hint}</span> : null}
    </button>
  )
}
