import { Search } from 'lucide-react'
import type { InputHTMLAttributes, ReactNode, Ref } from 'react'
import { cx } from '@solera/ui'

/**
 * Le champ de recherche qui ouvre une palette ou un sélecteur : une ligne filetée en
 * bas, la loupe, le champ, et ce que l'hôte pose au bout (un chargement, une fermeture,
 * un compte).
 *
 * Pas `Field` : `Field` est une entrée de formulaire, bordée et posée dans le contenu,
 * alors que cette ligne **est** l'en-tête de ce qu'elle filtre. Cinq copies la
 * recopiaient, dont quatre sans nom pour un lecteur d'écran — d'où `label`, obligatoire.
 */
export function SearchLine({
  label,
  dense = false,
  trailing,
  inputRef,
  className,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'className' | 'aria-label'> & {
  /** Le nom du champ pour un lecteur d'écran ; l'indication grise n'en tient pas lieu. */
  label: string
  /** 36 px au lieu de 48 : dans un popover ou une barre collée au fil. */
  dense?: boolean
  trailing?: ReactNode
  inputRef?: Ref<HTMLInputElement>
  /** Les classes de la ligne, pour la coller ou l'écarter de l'encoche. */
  className?: string
}) {
  return (
    <div className={cx('flex shrink-0 items-center gap-2 border-b border-line px-3', className)}>
      <Search size={dense ? 14 : 16} className="shrink-0 text-ink-faint" />
      <input
        {...props}
        ref={inputRef}
        aria-label={label}
        className={cx(
          'min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint',
          '[&::-webkit-search-cancel-button]:hidden',
          dense ? 'h-9' : 'h-12',
        )}
      />
      {trailing}
    </div>
  )
}
