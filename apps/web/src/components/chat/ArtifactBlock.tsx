import { Download, File, FileArchive, FileCode, FileImage, FileText, Share2, Workflow } from 'lucide-react'
import { useContext, useEffect, useState } from 'react'
import { Button, Card, IconButton, Select } from '@solera/ui'
import type { ArtifactDto, ContentBlock } from '@solera/protocol'
import type { ToolItem } from '../../lib/chat-fold'
import { FileLinkContext } from '../../lib/file-links'
import { openArtifact } from '../../lib/artifact-pane'
import { renderKindOf } from '../../lib/artifact-render'
import { formatBytes } from '../../lib/attachments'
import {
  artifactOf,
  canShareFiles,
  downloadArtifact,
  fetchArtifactVersions,
  isImageArtifact,
  shareArtifact,
} from '../../lib/artifacts'
import { useTranslate } from '../../lib/i18n'
import { Attachments } from './MessageBubble'

/**
 * Le fichier que l'agent vient de livrer, sous son appel `share_artifact`, et sous
 * l'en-tête du groupe d'outils quand celui-ci est replié.
 */
export function ArtifactBlock({ tool }: { tool: ToolItem }) {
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

  return (
    <div className="px-2.5 py-2">
      <ArtifactCard
        artifact={artifact}
        versions={versions}
        onPickVersion={setPicked}
        onOpen={scope ? () => openArtifact(scope, artifact) : () => window.open(artifact.url, '_blank', 'noopener')}
      />
    </div>
  )
}

/**
 * La carte d'un artefact : ce qu'il est d'un coup d'œil, et les trois gestes qu'on en
 * fait. Toute la carte ouvre l'aperçu ; enregistrer et partager restent à droite, en
 * icônes, pour que le nom garde la place.
 */
export function ArtifactCard({
  artifact,
  versions = [],
  onPickVersion,
  onOpen,
}: {
  artifact: ArtifactDto
  /** Les versions du même nom, la plus ancienne d'abord ; un sélecteur à partir de deux. */
  versions?: ArtifactDto[]
  onPickVersion?: (id: string) => void
  onOpen: () => void
}) {
  const t = useTranslate()
  const [failed, setFailed] = useState<'save' | 'share' | null>(null)
  const image = isImageArtifact(artifact)
  const images: Extract<ContentBlock, { type: 'image' }>[] = image
    ? [{ type: 'image', mimeType: artifact.mimeType, url: artifact.url }]
    : []
  const latest = versions[versions.length - 1]?.id

  return (
    <Card className="overflow-hidden">
      {image ? (
        <div className="border-b border-line p-2">
          <Attachments images={images} files={[]} />
        </div>
      ) : null}
      <div className="flex min-w-0 items-center gap-2 p-2">
        <button
          type="button"
          onClick={onOpen}
          title={t('artifact.open')}
          className="flex min-w-0 flex-1 items-center gap-3 rounded-md p-1 text-left hover:bg-surface-high focus-visible:outline-2 focus-visible:outline-accent"
        >
          <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-accent-wash text-accent">
            <ArtifactIcon artifact={artifact} />
          </span>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium text-ink">{artifact.filename}</span>
            <span className="truncate text-xs text-ink-faint">
              {extensionOf(artifact.filename)} · {formatBytes(artifact.sizeBytes)}
            </span>
          </span>
        </button>
        {versions.length > 1 && onPickVersion ? (
          <Select
            className="w-32 shrink-0"
            value={artifact.id}
            onChange={onPickVersion}
            options={[...versions].reverse().map((version) => ({
              value: version.id,
              label:
                version.id === latest
                  ? t('artifact.versionLatest', { version: version.version })
                  : t('artifact.versionN', { version: version.version }),
            }))}
          />
        ) : null}
        <IconButton
          size="sm"
          label={t('artifact.save')}
          onClick={() => {
            setFailed(null)
            downloadArtifact(artifact).catch(() => setFailed('save'))
          }}
        >
          <Download size={16} />
        </IconButton>
        {canShareFiles() ? (
          <IconButton
            size="sm"
            label={t('artifact.share')}
            onClick={() => {
              setFailed(null)
              shareArtifact(artifact).catch(() => setFailed('share'))
            }}
          >
            <Share2 size={16} />
          </IconButton>
        ) : null}
        <Button size="sm" variant="secondary" onClick={onOpen} className="max-sm:hidden">
          {t('artifact.open')}
        </Button>
      </div>
      {artifact.caption ? <p className="px-3 pb-2.5 text-xs text-ink-soft">{artifact.caption}</p> : null}
      {failed ? (
        <p className="px-3 pb-2.5 text-xs text-critical">
          {t(failed === 'share' ? 'artifact.shareFailed' : 'artifact.saveFailed')}
        </p>
      ) : null}
    </Card>
  )
}

function ArtifactIcon({ artifact }: { artifact: ArtifactDto }) {
  if (artifact.mimeType.startsWith('image/')) return <FileImage size={20} />
  if (/\.(zip|tar|gz|tgz|7z|rar)$/i.test(artifact.filename)) return <FileArchive size={20} />
  switch (renderKindOf(artifact)) {
    case 'mermaid':
      return <Workflow size={20} />
    case 'html':
    case 'svg':
      return <FileCode size={20} />
    case 'markdown':
    case 'text':
      return <FileText size={20} />
  }
  return artifact.mimeType === 'application/pdf' ? <FileText size={20} /> : <File size={20} />
}

/** « PDF », « ZIP » : l'extension dit le type mieux qu'un type MIME. */
function extensionOf(filename: string): string {
  const match = /\.([a-z0-9]{1,8})$/i.exec(filename)
  return match ? match[1]!.toUpperCase() : '—'
}
