import { ArrowLeft, X } from 'lucide-react'
import type { CardDto } from '@solera/protocol'
import { IconButton } from '@solera/ui'
import { CardDetail } from '../board/CardDetail'
import { Detail } from '../shell/Detail'
import { CardRefContext } from '../../lib/card-refs'
import { useDetailSurface } from '../../lib/detail-surface'
import { useTranslate } from '../../lib/i18n'

export interface CardSheetProps {
  open: boolean
  projectId: string
  card: CardDto
  /** Le nom de l'onglet du panneau où l'on revient, quand la fiche s'ouvre en pile. */
  back?: string
  onClose: () => void
  /** Une carte liée cliquée : la fiche passe à elle. */
  onSelect: (number: number) => void
  /** La session depuis laquelle on lit la carte, quand la fiche s'ouvre dans son panneau. */
  currentConversationId?: string
}

/**
 * La fiche d'une carte, partout où on l'ouvre (#343) : le tableau, les autres pages
 * (`?fiche=N`), le panneau d'une session. Une seule fiche, `CardDetail` ; ici, seulement
 * l'endroit où elle se pose, que `Detail` choisit — le tiroir commun sur une page, en
 * pile dans le panneau d'une conversation. La fiche porte sa propre tête : la fermeture
 * en bout de tête dans le tiroir, le retour en tête dans la pile.
 */
export function CardSheet({ open, projectId, card, back, onClose, onSelect, currentConversationId }: CardSheetProps) {
  const t = useTranslate()
  const stacked = useDetailSurface() !== 'drawer'
  const label = t('cardSheet.label', { number: card.number })
  // Le retour porte le nom de l'onglet où il ramène, comme celui de `StackHeader`.
  const backLabel = back ?? t('cardSheet.back')
  return (
    <Detail open={open} onClose={onClose} label={label} back={backLabel} width="wide">
      <CardRefContext.Provider value={projectId}>
        {/* Une fiche par carte : passer à une voisine n'y emporte ni l'éditeur ouvert ni
            la sous-tâche qu'on promouvait. */}
        <CardDetail
          key={card.id}
          card={card}
          projectId={projectId}
          onSelectCard={onSelect}
          onDeleted={onClose}
          currentConversationId={currentConversationId}
          lead={
            stacked ? (
              <IconButton label={backLabel} size="sm" onClick={onClose}>
                <ArrowLeft size={15} />
              </IconButton>
            ) : undefined
          }
          close={
            stacked ? undefined : (
              <IconButton label={t('drawer.close')} size="sm" onClick={onClose}>
                <X size={15} />
              </IconButton>
            )
          }
        />
      </CardRefContext.Provider>
    </Detail>
  )
}
