import { X } from 'lucide-react'
import type { CardDto } from '@solera/protocol'
import { descendantIds, useCards, useUpdateCard } from '../../lib/cards'
import { dayFromInput, dayInputValue } from '../../lib/dates'
import { useTranslate } from '../../lib/i18n'
import { Button, IconButton, cx } from '@solera/ui'
import { CardChooser } from './CardChooser'
import { CardLabel } from '../cards/CardLabel'

/**
 * L'échéance et la place dans l'arbre d'une carte : ce qu'on règle sur place.
 *
 * Deux champs et pas cinq : la maquette T2 en empilait autant qu'un ticket de forge,
 * et des cinq proposés un seul ajoute une colonne porteuse de sens nouveau (la date),
 * un autre réutilise la carte elle-même (la parente). Chacun est une ligne du tableau
 * des propriétés de `CardDetail`, qu'on lit avant de lire ce qu'il y a à faire.
 */
export function CardDue({ card, projectId }: { card: CardDto; projectId: string }) {
  const t = useTranslate()
  const updateCard = useUpdateCard(projectId)
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <label className="sr-only" htmlFor={`due-${card.id}`}>
        {t('board.card.due')}
      </label>
      <input
        id={`due-${card.id}`}
        type="date"
        value={card.dueAt === null ? '' : dayInputValue(card.dueAt)}
        onChange={(event) => {
          const dueAt = dayFromInput(event.target.value)
          // Un champ vidé est une échéance retirée ; une saisie en cours (« 20 » dans
          // l'année) n'est pas une date et n'écrit rien.
          if (dueAt === null && event.target.value !== '') return
          updateCard.mutate({ id: card.id, dueAt })
        }}
        className={cx(
          'min-w-0 rounded-md border border-transparent bg-transparent px-1.5 py-1 text-sm text-ink-soft outline-none',
          'hover:border-line focus:border-accent',
          card.dueAt === null && 'text-ink-faint',
        )}
      />
      {card.dueAt !== null ? (
        <IconButton
          label={t('board.card.due.clear')}
          size="sm"
          onClick={() => updateCard.mutate({ id: card.id, dueAt: null })}
        >
          <X size={13} />
        </IconButton>
      ) : null}
    </div>
  )
}

export function CardParent({
  card,
  projectId,
  onSelectCard,
}: {
  card: CardDto
  projectId: string
  onSelectCard: (number: number) => void
}) {
  const t = useTranslate()
  const updateCard = useUpdateCard(projectId)
  const { data: cards } = useCards(projectId)

  /**
   * Les cartes qui ont déjà des enfants, proposées d'abord : une parente se réutilise
   * bien plus souvent qu'il ne s'en crée. Ni la carte ni ses descendantes : l'arbre
   * ferait une boucle, et le serveur le refuserait.
   */
  const below = descendantIds(cards ?? [], card.id)
  const parents = (cards ?? []).filter((other) => other.children.length > 0 && other.id !== card.id && !below.has(other.id))

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {card.parent ? (
        <>
          <button
            type="button"
            onClick={() => onSelectCard(card.parent?.number ?? card.number)}
            className="flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-sm text-ink-soft hover:bg-surface-high hover:text-ink"
          >
            <CardLabel number={card.parent.number} title={card.parent.title} />
          </button>
          <IconButton
            label={t('board.card.parent.clear')}
            size="sm"
            onClick={() => updateCard.mutate({ id: card.id, parentId: null })}
          >
            <X size={13} />
          </IconButton>
        </>
      ) : (
        <CardChooser
          projectId={projectId}
          label={t('board.card.parent.choose')}
          excludeIds={[card.id, ...below]}
          suggested={parents.map(({ id, number, title, column }) => ({ id, number, title, column }))}
          suggestedLabel={t('board.card.parent.existing')}
          onPick={(picked) => updateCard.mutate({ id: card.id, parentId: picked.id })}
          trigger={
            <Button variant="ghost" size="sm">
              {t('board.card.parent.choose')}
            </Button>
          }
        />
      )}
    </div>
  )
}
