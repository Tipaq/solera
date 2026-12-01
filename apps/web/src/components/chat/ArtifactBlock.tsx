import { Download, Share2 } from 'lucide-react'
import { useContext, useState } from 'react'
import { Button } from '@solera/ui'
import type { ContentBlock } from '@solera/protocol'
import type { ToolItem } from '../../lib/chat-fold'
import { FileLinkContext } from '../../lib/file-links'
import { openArtifact } from '../../lib/artifact-pane'
import { artifactOf, isImageArtifact, saveArtifact } from '../../lib/artifacts'
import { useTranslate } from '../../lib/i18n'
import { Attachments } from './MessageBubble'

/**
 * Le fichier que l'agent vient de livrer, sous son appel `share_artifact`.
 *
 * Il réutilise les blocs `image` et `file` des pièces jointes : une image s'affiche en
 * ligne avec sa visionneuse, un PDF s'ouvre dans le navigateur, le reste devient une
 * carte nom, taille. « Enregistrer » ouvre la feuille de partage sur téléphone et
 * télécharge sur ordinateur.
 */
export function ArtifactBlock({ tool }: { tool: ToolItem }) {
  const t = useTranslate()
  const [failed, setFailed] = useState(false)
  const scope = useContext(FileLinkContext)
  const artifact = artifactOf(tool.output)
  if (!artifact) return null

  const image = isImageArtifact(artifact)
  const images: Extract<ContentBlock, { type: 'image' }>[] = image
    ? [{ type: 'image', mimeType: artifact.mimeType, url: artifact.url }]
    : []
  const files: Extract<ContentBlock, { type: 'file' }>[] = image
    ? []
    : [{ type: 'file', name: artifact.filename, mimeType: artifact.mimeType, sizeBytes: artifact.sizeBytes, url: artifact.url }]

  return (
    <div className="flex flex-col gap-2 border-t border-line px-2.5 py-2">
      {artifact.caption ? <p className="text-xs text-ink-soft">{artifact.caption}</p> : null}
      <Attachments images={images} files={files} />
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setFailed(false)
            saveArtifact(artifact).catch(() => setFailed(true))
          }}
        >
          {typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' ? (
            <Share2 size={14} />
          ) : (
            <Download size={14} />
          )}
          {t('artifact.save')}
        </Button>
        {scope ? (
          <Button size="sm" variant="secondary" onClick={() => openArtifact(scope, artifact)}>
            {t('artifact.open')}
          </Button>
        ) : null}
        {failed ? <span className="text-xs text-critical">{t('artifact.saveFailed')}</span> : null}
      </div>
    </div>
  )
}
