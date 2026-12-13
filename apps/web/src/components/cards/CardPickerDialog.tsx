import { SquareKanban } from 'lucide-react'
import type { CardDto } from '@solera/protocol'
import { useTranslate } from '../../lib/i18n'
import { PickerDialog } from '../PickerDialog'

/**
 * Choisir une carte : le sélecteur générique, le numéro en repère à droite, et une
 * recherche par titre ou par numéro (« #12 »). L'appelant choisit les cartes proposées.
 */
export function CardPickerDialog({
  title,
  cards,
  open,
  onOpenChange,
  onPick,
  placeholder,
  empty,
  withIcon = false,
}: {
  title: string
  cards: readonly Pick<CardDto, 'id' | 'number' | 'title'>[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (cardId: string) => void
  /** « Chercher une carte, #numéro… » par défaut. */
  placeholder?: string
  /** « Aucune carte ne correspond. » par défaut. */
  empty?: string
  /** L'icône de carte devant chaque ligne. */
  withIcon?: boolean
}) {
  const t = useTranslate()
  return (
    <PickerDialog
      title={title}
      items={cards}
      keyOf={(card) => card.id}
      labelOf={(card) => card.title}
      hintOf={(card) => `#${card.number}`}
      searchOf={(card) => `${card.number} ${card.title}`}
      iconOf={withIcon ? () => <SquareKanban size={14} className="text-ink-faint" /> : undefined}
      open={open}
      onOpenChange={onOpenChange}
      onPick={(card) => onPick(card.id)}
      placeholder={placeholder ?? t('cards.picker.placeholder')}
      empty={empty ?? t('cards.picker.empty')}
    />
  )
}
