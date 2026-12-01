import { Download, Share2 } from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import { Button } from '@solera/ui'
import type { ArtifactDto, ContentBlock } from '@solera/protocol'
import type { ToolItem } from '../../lib/chat-fold'
import { FileLinkContext } from '../../lib/file-links'
import { openArtifact } from '../../lib/artifact-pane'
import { artifactOf, fetchArtifactVersions, isImageArtifact, saveArtifact } from '../../lib/artifacts'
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
  const delivered = artifactOf(tool.output)
  const [versions, setVersions] = useState<ArtifactDto[]>([])
  const [picked, setPicked] = useState<string | null>(null)
  const deliveredId = delivered?.id
  const deliveredVersion = delivered?.version ?? 1

  // Une v2 sait qu'elle a des aînées ; la liste n'est lue que dans ce cas.
  useEffect(() => {
    if (!deliveredId || deliveredVersion < 2) return
    let live = true
    fetchArtifactVersions(deliveredId)
      .then((list) => live && setVersions(list))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [deliveredId, deliveredVersion])

  const artifact = versions.find((version) => version.id === picked) ?? delivered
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
      {versions.length > 1 ? (
        <select
          aria-label={t('artifact.version')}
          className="w-fit rounded-md border border-line bg-surface px-2 py-1 text-xs text-ink"
          value={artifact.id}
          onChange={(event) => setPicked(event.target.value)}
        >
          {[...versions].reverse().map((version, index) => (
            <option key={version.id} value={version.id}>
              {index === 0
                ? t('artifact.versionLatest', { version: version.version })
                : t('artifact.versionN', { version: version.version })}
            </option>
          ))}
        </select>
      ) : null}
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
