import { useEffect, useRef, type ReactNode } from 'react'
import { cx } from '@solera/ui'

/**
 * La liste de suggestions d'un champ : celles du composer (`/`, `$`, `@`, `@@`, `#`),
 * de l'écriture d'une carte, du choix d'un dépôt, de l'ouverture rapide et de la
 * recherche des réglages.
 *
 * Huit copies de cette liste coexistaient, chacune avec son fond actif, son défilement
 * et son `onMouseDown`. Le champ garde ce qui lui est propre — le clavier, le filtre,
 * l'endroit où la liste se pose — et la liste ne porte que la mécanique commune.
 *
 * `floating` pose la liste en surface flottante au-dessus ou sous le champ ; `inline`
 * la laisse dans le cadre qui la porte, une palette en dialogue par exemple.
 */
export function SuggestList<T>({
  items,
  active,
  itemKey,
  label,
  id,
  empty,
  footer,
  optionLabel,
  variant = 'floating',
  className,
  onPick,
  onHover,
  children,
}: {
  items: readonly T[]
  active: number
  itemKey: (item: T) => string | number
  label: string
  /** Donné, chaque option reçoit `${id}-${index}`, pour l'`aria-activedescendant` du champ. */
  id?: string
  /** Le nom de l'option pour un lecteur d'écran, quand son texte en dit plus que lui. */
  optionLabel?: (item: T) => string
  /** Dit à la place de la liste quand elle est vide ; sans lui, rien ne s'affiche. */
  empty?: ReactNode
  /** Une ligne sous les options : un raccourci, une liste tronquée. */
  footer?: ReactNode
  variant?: 'floating' | 'inline'
  className?: string
  onPick: (item: T) => void
  onHover: (index: number) => void
  children: (item: T, selected: boolean) => ReactNode
}) {
  const list = useRef<HTMLUListElement>(null)

  // La navigation au clavier peut sortir de la zone visible : l'élément actif est
  // ramené dans le cadre, sans faire défiler ce qu'il y a derrière.
  useEffect(() => {
    list.current?.querySelectorAll('[role="option"]')[active]?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const frame = variant === 'floating' ? 'surface rounded-lg border border-line shadow-float' : ''

  if (items.length === 0) {
    if (!empty) return null
    return (
      <p role="status" className={cx(frame, 'p-2.5 text-xs text-ink-faint', className)}>
        {empty}
      </p>
    )
  }

  return (
    <ul
      ref={list}
      id={id}
      role="listbox"
      aria-label={label}
      className={cx(frame, variant === 'floating' && 'max-h-56', 'overflow-y-auto p-1', className)}
    >
      {items.map((item, index) => (
        <li key={itemKey(item)} role="presentation">
          <button
            type="button"
            id={id ? `${id}-${index}` : undefined}
            role="option"
            aria-selected={index === active}
            aria-label={optionLabel?.(item)}
            tabIndex={-1}
            // `onMouseDown` : un `onClick` laisserait d'abord le champ perdre le focus,
            // ce qui referme la liste avant que le choix soit pris en compte.
            onMouseDown={(event) => {
              event.preventDefault()
              onPick(item)
            }}
            onMouseEnter={() => onHover(index)}
            className={cx(
              'flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm',
              index === active ? 'bg-accent-wash text-ink' : 'text-ink-soft',
            )}
          >
            {children(item, index === active)}
          </button>
        </li>
      ))}
      {footer ? (
        <li role="presentation" className="mt-1 border-t border-line px-2 pt-1.5 pb-0.5 text-meta text-ink-faint">
          {footer}
        </li>
      ) : null}
    </ul>
  )
}
