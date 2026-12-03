import { useState } from 'react'
import type { CardDto } from '@solera/protocol'
import { Tooltip, cx } from '@solera/ui'
import { milestoneFlag } from '../../lib/card-sheet'
import { useUpdateCard } from '../../lib/cards'
import { useTranslate } from '../../lib/i18n'

/**
 * La case « C'est un jalon » (FLG-1) : cochée et grisée d'office quand la carte a des
 * enfants, grisée quand elle est rangée dans un jalon, libre sinon.
 */
export function CardMilestoneFlag({ projectId, card }: { projectId: string; card: CardDto }) {
  const t = useTranslate()
  const update = useUpdateCard(projectId)
  const flag = milestoneFlag(card)
  // Pendant l'écriture, la case dit déjà ce qu'on a demandé.
  const [asked, setAsked] = useState<boolean | null>(null)
  const checked = asked ?? flag.checked
  const tip =
    flag.reason === 'children'
      ? t(card.children.length > 1 ? 'cardSheet.milestone.forced.many' : 'cardSheet.milestone.forced.one', { count: card.children.length })
      : flag.reason === 'parent'
        ? t('cardSheet.milestone.child')
        : t('cardSheet.milestone.free')
  return (
    <div className="flex flex-col gap-1">
      <Tooltip label={tip}>
        <label
          className={cx(
            'inline-flex min-h-9 items-center gap-2 text-sm pointer-coarse:min-h-11',
            flag.disabled ? 'text-ink-faint' : 'cursor-pointer text-ink-soft hover:text-ink',
          )}
        >
          <input
            type="checkbox"
            className="size-4 accent-[var(--color-accent)]"
            checked={checked}
            disabled={flag.disabled || update.isPending}
            onChange={(event) => {
              setAsked(event.target.checked)
              update.mutate({ id: card.id, milestone: event.target.checked }, { onSettled: () => setAsked(null) })
            }}
          />
          {t('cardSheet.milestone')}
        </label>
      </Tooltip>
      {/* Au doigt, pas d'infobulle : la raison d'une case grisée s'écrit dessous. */}
      {flag.disabled ? <p className="hidden text-meta text-ink-faint pointer-coarse:block">{tip}</p> : null}
      {update.isError ? (
        <p role="alert" className="text-xs text-critical">
          {t('cardSheet.milestone.error')}
        </p>
      ) : null}
    </div>
  )
}
