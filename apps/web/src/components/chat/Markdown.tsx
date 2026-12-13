import { useContext, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useCardRefs } from '../../lib/card-refs'
import { openTab } from '../../lib/editor-tabs'
import { FileLinkContext, useKnownFiles } from '../../lib/file-links'
import { parseMarkdown } from '../../lib/markdown'
import { useSessionReferences } from '../../lib/session-references'
import { setPanelOpen, setPanelTab } from '../../lib/panel'
import { ImageLightbox } from '../panel/ImageView'
import { openInPanel } from '../WebLink'
import { useCardRefPreview } from '../board/CardRefPreview'
import { CodeBlock } from './CodeBlock'
import { MermaidDiagram } from './MermaidDiagram'
import { MarkdownTable } from './MarkdownTable'
import { useSessionReferencePortals } from './SessionReference'

/**
 * Rendu d'un texte markdown.
 *
 * Le document est découpé : les blocs de code et les tableaux deviennent des
 * composants React, qui portent leur barre d'outils, et tout le reste est le HTML de
 * markdown-it, stylé par les règles `.sg-markdown`.
 */
/**
 * `base` : dossier du fichier rendu, quand le texte en est un. Ses liens relatifs en
 * partent, au lieu de partir de la racine du workspace.
 */
export function Markdown({
  text,
  base,
}: {
  text: string
  base?: string
}) {
  const conversationId = useContext(FileLinkContext)
  const [viewing, setViewing] = useState<{ src: string; name: string } | null>(null)
  // Les cartes du projet, quand l'écran en a un : leurs `#12` deviennent des liens.
  // Index partagés par tous les messages : construits une fois par réponse, pas par bulle.
  const { projectId, cards: cardsByNumber, numbers: cards } = useCardRefs()
  const cardRefs = useCardRefPreview(projectId, cardsByNumber)
  // Et ses sessions : un `session:<id>` devient la puce de la session citée.
  const { sessions, ids: sessionIds, loading: loadingSessions } = useSessionReferences(projectId)
  const origin = window.location.origin
  const root = useRef<HTMLDivElement>(null)

  // Première passe : ce que le texte cite. Elle ne produit aucun lien de fichier, mais
  // son HTML est celui affiché tant que la réponse du serveur n'est pas là.
  const found = useMemo(
    () =>
      parseMarkdown(text, {
        scope: conversationId ?? undefined,
        base,
        cards,
        projectId,
        sessionIds,
        origin,
      }),
    [text, conversationId, base, cards, projectId, sessionIds, origin],
  )
  const known = useKnownFiles(found.candidates)

  // Seconde passe, une fois les fichiers connus. Sautée quand aucun candidat du texte
  // n'en fait partie, ce qui est le cas le plus fréquent.
  const linkable = useMemo(
    () => [...found.candidates].some((path) => known.has(path)),
    [found.candidates, known],
  )
  const segments = useMemo(
    () =>
      linkable
        ? parseMarkdown(text, {
            knownFiles: known,
            scope: conversationId ?? undefined,
            base,
            cards,
            projectId,
            sessionIds,
            origin,
          }).segments
        : found.segments,
    [linkable, text, known, conversationId, base, cards, projectId, sessionIds, origin, found.segments],
  )
  const sessionRefs = useSessionReferencePortals({ root, segments, sessions, loading: loadingSessions })

  /**
   * Ouverture d'un chemin cité.
   *
   * Écouteur unique sur le conteneur plutôt qu'un par lien : le HTML est injecté tel
   * quel, il n'y a pas de composant React où accrocher un `onClick`.
   */
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-sg-path]')
    const path = target?.dataset.sgPath

    // Une image du web, qui n'est pas un fichier du projet : la visionneuse en plein
    // écran plutôt que rien. Celle qu'un lien enveloppe garde son lien.
    const image = event.target as HTMLElement
    if (!path && image instanceof HTMLImageElement && image.hasAttribute('data-sg-web-image') && !image.closest('a')) {
      setViewing({ src: image.currentSrc || image.src, name: image.alt || image.src.split('/').pop() || '' })
      return
    }

    // Un lien vers le web s'ouvre dans la vue *Web* du panneau, sans quitter le fil.
    const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[href]')
    if (!path && link && openInPanel(event, conversationId, link.href)) return
    if (!path || !conversationId) return

    event.preventDefault()
    openTab(conversationId, path)
    setPanelTab('files')
    setPanelOpen(true)
  }

  return (
    // Sur le conteneur entier et non segment par segment : un `#12` peut aussi bien
    // tomber dans une cellule de tableau, rendue par son propre composant.
    <div ref={root} className="sg-reading flex flex-col gap-3" {...cardRefs.handlers}>
      {cardRefs.preview}
      {sessionRefs}
      {segments.map((segment, index) => {
        // L'index comme clé : les segments n'ont pas d'identité propre et la liste est
        // reconstruite entièrement à chaque changement du texte.
        const key = `${segment.kind}-${index}`

        if (segment.kind === 'code') {
          if (segment.language === 'mermaid') return <MermaidDiagram key={key} code={segment.code} name={segment.language} />
          return <CodeBlock key={key} language={segment.language} code={segment.code} />
        }
        if (segment.kind === 'table') {
          return <MarkdownTable key={key} html={segment.html} rows={segment.rows} />
        }
        return <MarkdownHtml key={key} html={segment.html} onClick={onClick} />
      })}
      {viewing ? <ImageLightbox src={viewing.src} name={viewing.name} onOpenChange={(open) => { if (!open) setViewing(null) }} /> : null}
    </div>
  )
}

/**
 * Un bloc de HTML rendu, gardé tel quel tant que son texte ne change pas.
 *
 * React réécrit `innerHTML` dès que l'objet `__html` change, même à texte égal : chaque
 * rendu du fil effaçait alors les puces de session montées dedans, et la sélection du
 * lecteur avec. L'objet ne change donc qu'avec le texte.
 */
function MarkdownHtml({ html, onClick }: { html: string; onClick: (event: MouseEvent<HTMLDivElement>) => void }) {
  const markup = useMemo(() => ({ __html: html }), [html])
  return <div className="sg-markdown" onClick={onClick} dangerouslySetInnerHTML={markup} />
}
