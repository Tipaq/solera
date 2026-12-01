import { Download, Loader, Share2, X } from 'lucide-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Banner, Button, PanelToolbar, cx, panelGestureClass } from '@solera/ui'
import { closeArtifact, isTextArtifact, useArtifactPane } from '../../lib/artifact-pane'
import { canShareFiles, downloadArtifact, isImageArtifact, shareArtifact } from '../../lib/artifacts'
import { htmlArtifactDocument, HTML_SANDBOX, renderKindOf, svgDataUrl } from '../../lib/artifact-render'
import { formatBytes } from '../../lib/attachments'
import { useTranslate } from '../../lib/i18n'
import { Markdown } from '../chat/Markdown'
import { MermaidDiagram } from '../chat/MermaidDiagram'
import { iconToolClass } from '../toolbar/OneLineToolbar'

/** Au-delà, le texte ne se lit plus dans un panneau : on propose de l'enregistrer. */
const TEXT_LIMIT = 512 * 1024

/**
 * La vue *Artefact* : le fichier livré par l'agent, ouvert depuis le fil.
 *
 * Image et PDF s'affichent tels quels, le texte se lit ; le Markdown se rend comme dans le
 * fil, le SVG comme une image, le HTML dans un cadre isolé (voir `artifact-render`). Le reste
 * montre sa carte et « Enregistrer ».
 */
export function ArtifactPane({ scope }: { scope: string }) {
  const t = useTranslate()
  const artifact = useArtifactPane(scope)
  const [failed, setFailed] = useState<'save' | 'share' | null>(null)
  const kind = artifact ? renderKindOf(artifact) : 'none'
  const text = artifact !== null && (isTextArtifact(artifact) || kind !== 'none') && artifact.sizeBytes <= TEXT_LIMIT
  const content = useQuery({
    queryKey: ['artifact-text', artifact?.id],
    queryFn: async () => {
      const response = await fetch(artifact?.url ?? '', { credentials: 'same-origin' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.text()
    },
    enabled: text,
    staleTime: Infinity,
    retry: false,
  })
  if (!artifact) return null

  const image = isImageArtifact(artifact)
  const pdf = artifact.mimeType === 'application/pdf'

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PanelToolbar>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink" title={artifact.filename}>
          {artifact.filename}
        </span>
        <span className="hidden shrink-0 text-xs text-ink-faint @min-[24rem]:inline">{formatBytes(artifact.sizeBytes)}</span>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => {
            setFailed(null)
            downloadArtifact(artifact).catch(() => setFailed('save'))
          }}
        >
          <Download size={14} />
          {t('artifact.save')}
        </Button>
        {canShareFiles() ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setFailed(null)
              shareArtifact(artifact).catch(() => setFailed('share'))
            }}
          >
            <Share2 size={14} />
            {t('artifact.share')}
          </Button>
        ) : null}
        <button
          type="button"
          onClick={() => closeArtifact(scope)}
          title={t('artifact.close')}
          aria-label={t('artifact.close')}
          className={cx(panelGestureClass, 'shrink-0', iconToolClass)}
        >
          <X size={15} />
        </button>
      </PanelToolbar>

      {failed ? <Banner>{t(failed === 'share' ? 'artifact.shareFailed' : 'artifact.saveFailed')}</Banner> : null}
      {artifact.caption ? <p className="shrink-0 border-b border-line px-3 py-2 text-xs text-ink-soft">{artifact.caption}</p> : null}

      <div className="flex min-h-0 flex-1 flex-col overflow-auto pb-safe">
        {image ? (
          <img src={artifact.url} alt={artifact.filename} className="m-auto max-h-full max-w-full object-contain" />
        ) : pdf ? (
          <iframe src={artifact.url} title={artifact.filename} className="min-h-0 w-full flex-1 border-0 bg-white" />
        ) : text ? (
          content.isPending ? (
            <p className="flex items-center gap-1.5 px-4 py-3 text-xs text-ink-faint">
              <Loader size={11} className="animate-spin" />
              {t('artifact.loading')}
            </p>
          ) : content.error ? (
            <div className="p-3"><Banner>{t('artifact.loadFailed')}</Banner></div>
          ) : kind === 'markdown' ? (
            <div className="p-3"><Markdown text={content.data} /></div>
          ) : kind === 'mermaid' ? (
            <MermaidDiagram code={content.data} name={artifact.filename} />
          ) : kind === 'svg' ? (
            <img src={svgDataUrl(content.data)} alt={artifact.filename} className="m-auto max-h-full max-w-full object-contain" />
          ) : kind === 'html' ? (
            <iframe
              srcDoc={htmlArtifactDocument(content.data)}
              sandbox={HTML_SANDBOX}
              referrerPolicy="no-referrer"
              title={artifact.filename}
              className="min-h-0 w-full flex-1 border-0 bg-white"
            />
          ) : (
            <pre className="whitespace-pre-wrap break-words p-3 font-mono text-xs text-ink">{content.data}</pre>
          )
        ) : (
          <p className="m-auto px-4 text-center text-sm text-ink-soft">{t('artifact.noPreview')}</p>
        )}
      </div>
    </div>
  )
}
