import { cx } from '@solera/ui'

/**
 * « #n titre » : le libellé d'une carte, partout où on la cite en ligne. Le numéro en
 * chiffres tabulaires, à l'encre pâle, à la taille du texte qui l'entoure ; le titre
 * hérite de la couleur et du poids de son parent.
 *
 * Par défaut, une ligne : le numéro ne se coupe jamais, le titre se tronque. `wrap` laisse
 * le libellé couler en ligne, pour un titre qui passe à la ligne ou que le parent coupe
 * (`line-clamp`).
 *
 * L'espace entre numéro et titre reste dans le texte, même en flex où il ne se voit pas :
 * le libellé se lit et se copie « #n titre », pas « #ntitre ».
 *
 * Un libellé seul, sans geste : la référence qui ouvre la fiche, c'est `CardRef`.
 */
export function CardLabel({
  number,
  title,
  wrap = false,
  className,
  titleClassName,
  rowTitle = false,
}: {
  number: number
  title: string
  wrap?: boolean
  className?: string
  /** Le titre seul : un barré, une encre propre. */
  titleClassName?: string
  /** Pose `data-row-title` sur le titre seul, le crochet des suites UI qui trient par titre. */
  rowTitle?: boolean
}) {
  if (wrap) {
    return (
      <span className={className}>
        <span className="tabular-nums text-ink-faint">#{number}</span>{' '}
        <span data-row-title={rowTitle || undefined} className={titleClassName}>
          {title}
        </span>
      </span>
    )
  }
  return (
    <span className={cx('flex min-w-0 items-baseline gap-1.5', className)}>
      <span className="shrink-0 tabular-nums text-ink-faint">#{number}</span>{' '}
      <span data-row-title={rowTitle || undefined} className={cx('min-w-0 truncate', titleClassName)}>
        {title}
      </span>
    </span>
  )
}
