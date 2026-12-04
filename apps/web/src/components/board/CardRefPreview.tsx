import { MessageSquare } from 'lucide-react'
import type { FocusEvent, MouseEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import type { CardDto } from '@solera/protocol'
import { HoverCard, useHoverCard } from '@solera/ui'
import { cardHref } from '../../lib/card-refs'
import { pluralOf, useTranslate } from '../../lib/i18n'
import { ColumnDot } from './ColumnDot'
import { columnLabel } from './columns'

const EXCERPT_CHARS = 240

/** Le bouton de référence sous un événement, et le numéro qu'il porte. */
function referenceOf(target: EventTarget | null): { element: HTMLElement; number: number } | null {
  const element = target instanceof Element ? target.closest<HTMLElement>('[data-sg-card]') : null
  const number = Number(element?.dataset.sgCard)
  return element && Number.isInteger(number) ? { element, number } : null
}

/**
 * Les `#12` d'un texte rendu : le clic ouvre la carte, le survol ou le focus en montrent
 * un aperçu (colonne, titre, début de la description).
 *
 * Un écouteur délégué sur le conteneur, comme pour les chemins de fichiers : le HTML de
 * markdown-it est injecté tel quel, sans composant React où accrocher un écouteur par
 * référence. L'aperçu est en portail et ne prend pas le pointeur : il se lit, il ne
 * s'utilise pas, et c'est le clic sur la référence qui mène à la carte.
 */
export function useCardRefPreview(projectId: string | null, cards: Map<number, CardDto>) {
  const navigate = useNavigate()
  const { shown, show: showCard, hide: hideCard } = useHoverCard<CardDto>()

  const show = (target: EventTarget | null, immediate: boolean) => {
    const reference = referenceOf(target)
    const card = reference ? cards.get(reference.number) : undefined
    if (reference && card) showCard(reference.element, card, { immediate })
  }
  const hide = (target: EventTarget | null, next: EventTarget | null) => {
    const reference = referenceOf(target)
    // Passer du bouton à son propre texte n'est pas le quitter.
    if (!reference || (next instanceof Node && reference.element.contains(next))) return
    hideCard()
  }

  const handlers = {
    onMouseOver: (event: MouseEvent) => show(event.target, false),
    onMouseOut: (event: MouseEvent) => hide(event.target, event.relatedTarget),
    onFocus: (event: FocusEvent) => show(event.target, true),
    onBlur: (event: FocusEvent) => hide(event.target, event.relatedTarget),
    onClickCapture: (event: MouseEvent) => {
      const reference = referenceOf(event.target)
      if (!reference || !projectId || !cards.has(reference.number)) return
      event.preventDefault()
      event.stopPropagation()
      hideCard()
      const href = cardHref(projectId, reference.number)
      // Ctrl ou Cmd : dans un nouvel onglet, comme un lien, sans quitter le fil.
      if (event.metaKey || event.ctrlKey) window.open(href, '_blank', 'noopener')
      else navigate(href)
    },
  }

  return {
    handlers,
    preview: shown ? (
      <HoverCard anchor={shown.anchor}>
        <CardPreview card={shown.value} />
      </HoverCard>
    ) : null,
  }
}

function CardPreview({ card }: { card: CardDto }) {
  const t = useTranslate()
  const excerpt = card.description.trim().replace(/\s+/g, ' ')

  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2 text-meta text-ink-faint">
        <ColumnDot column={card.column} />
        <span>{columnLabel(card.column)}</span>
        <span className="ml-auto font-medium">#{card.number}</span>
      </div>
      <p className="text-sm font-semibold leading-snug text-ink">{card.title}</p>
      {excerpt ? (
        <p className="line-clamp-4 text-xs leading-relaxed text-ink-soft">
          {excerpt.length > EXCERPT_CHARS ? `${excerpt.slice(0, EXCERPT_CHARS)}…` : excerpt}
        </p>
      ) : null}
      {card.conversations.length > 0 ? (
        <span className="inline-flex items-center gap-1 text-meta text-ink-faint">
          <MessageSquare size={11} />
          {t(`board.card.sessions.${pluralOf(card.conversations.length)}`, { count: card.conversations.length })}
        </span>
      ) : null}
    </div>
  )
}
