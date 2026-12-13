import { Plus, Search } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button, cx } from '@solera/ui'

/**
 * La barre de liste commune (#352), sous l'en-tête d'une page : 50 px, sans filet. Chercher
 * à gauche, les filtres en pastilles, créer au bout (`CreateButton`). Elle défile de côté
 * plutôt que de passer à la ligne.
 */
export function ListBar({ children }: { children: ReactNode }) {
  return <div className="flex h-[50px] shrink-0 items-center gap-2 overflow-x-auto px-4 md:px-6">{children}</div>
}

/** Le champ de recherche de la barre : 240 px, la loupe dedans. */
export function ListSearch({ value, onChange, placeholder }: { value: string; onChange: (next: string) => void; placeholder: string }) {
  return (
    <label className="relative flex shrink-0 items-center">
      <Search size={14} className="pointer-events-none absolute left-2.5 text-ink-faint" />
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        aria-label={placeholder}
        placeholder={placeholder}
        className="h-8 w-60 rounded-md border border-line bg-canvas pr-2.5 pl-8 text-sm"
      />
    </label>
  )
}

/**
 * Un filtre rapide de la barre, comme chez GitHub ou Linear : arrondi, teinté une fois
 * actif, et un second clic le retire. Le point et le compte suivent le libellé.
 */
export function ListFilter({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cx(
        'flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors',
        active ? 'border-accent/50 bg-accent-wash font-medium text-ink' : 'border-line text-ink-soft hover:border-line-strong hover:text-ink',
      )}
    >
      {children}
    </button>
  )
}

/** Le même bouton de création partout : secondaire, petit, un + et « Nouveau … », au bout de la barre. */
export function CreateButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <Button size="sm" variant="secondary" icon={<Plus size={14} />} className="ml-auto shrink-0" onClick={onClick}>
      {children}
    </Button>
  )
}
