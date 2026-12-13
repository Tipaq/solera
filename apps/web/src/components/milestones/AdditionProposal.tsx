import { Check } from 'lucide-react'
import { Button } from '@solera/ui'
import { useTranslate, pluralOf } from '../../lib/i18n'
import type { ProposedAddition } from '../../lib/refinement'

/**
 * **L'ajout proposé** (#196, spec jalons AFF-7) : où la session d'affinage range ce qu'on
 * a ajouté au jalon, en nouvelles cartes, à accepter ou à laisser. Rien n'est écrit avant
 * le clic.
 */
export function AdditionProposal({
  addition,
  canDecide,
  busy,
  error,
  onDecide,
}: {
  addition: ProposedAddition
  /** Le propriétaire du projet seul tranche ; les autres lisent. */
  canDecide: boolean
  busy: boolean
  error: string | null
  onDecide: (accept: boolean) => void
}) {
  const t = useTranslate()
  return (
    <div className="flex flex-col gap-2 rounded-lg border border-accent/40 bg-accent-wash/20 px-3.5 py-3 text-sm">
      <span className="font-medium text-ink">
        {t(`milestone.addition.cards.${pluralOf(addition.cards.length)}`, { count: addition.cards.length })}
      </span>
      <ul className="flex flex-col gap-1 text-ink-soft">
        {addition.cards.map((card) => (
          <li key={card.key} className="flex items-center gap-2">
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-ink-faint" />
            <span className="min-w-0 truncate">{card.title}</span>
            <span className="shrink-0 text-xs text-ink-faint">
              {card.after === null
                ? t('milestone.addition.startsNow')
                : 'number' in card.after
                  ? t('milestone.addition.afterCard', { number: card.after.number })
                  : t('milestone.addition.afterDraft', { title: card.after.title })}
            </span>
          </li>
        ))}
      </ul>
      {error ? (
        <p role="alert" className="text-xs text-critical">
          {t('milestone.addition.failed', { error })}
        </p>
      ) : null}
      {canDecide ? (
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onDecide(false)}>
            {t('milestone.addition.leave')}
          </Button>
          <Button size="sm" icon={<Check size={14} />} disabled={busy} onClick={() => onDecide(true)}>
            {t(`milestone.addition.create.${pluralOf(addition.cards.length)}`, { count: addition.cards.length })}
          </Button>
        </div>
      ) : (
        <span className="text-xs text-ink-faint">{t('cardFiling.ownerOnly')}</span>
      )}
    </div>
  )
}
