import { Download, ExternalLink, FileText, Package, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { ArtifactListItemDto } from '@solera/protocol'
import { Banner, ConfirmDialog, EmptyState, IconButton } from '@solera/ui'
import { PlaceBand } from '../components/places/PlaceShell'
import { NO_PROJECT_FILTER, useArtifacts, useDeleteArtifact } from '../lib/artifact-list'
import { downloadArtifact } from '../lib/artifacts'
import { formatBytes } from '../lib/attachments'
import { locale, useTranslate } from '../lib/i18n'
import { useProjects } from '../lib/projects'

/**
 * Tous les fichiers que les agents ont livrés, projets confondus ou filtrés sur l'un.
 *
 * Un artefact survit à son fil : la page les liste donc par leur propre table, et un
 * fil supprimé n'en retire aucun. C'est aussi d'ici qu'on les supprime — le contenu,
 * rangé une fois par empreinte, n'est libéré que lorsque le dernier artefact qui le lit
 * disparaît.
 */
export function ArtifactsPage() {
  const t = useTranslate()
  const [params, setParams] = useSearchParams()
  const project = params.get('projet')
  const { data: projects } = useProjects()
  const { data: artifacts, isPending, isError } = useArtifacts(project)
  const remove = useDeleteArtifact()
  const [confirming, setConfirming] = useState<ArtifactListItemDto | null>(null)
  const [failed, setFailed] = useState(false)

  const nameOf = (id: string | null) =>
    id ? (projects?.find((entry) => entry.id === id)?.name ?? t('artifacts.project.unknown')) : t('artifacts.project.none')

  const choose = (value: string) => {
    const next = new URLSearchParams(params)
    if (value) next.set('projet', value)
    else next.delete('projet')
    setParams(next, { replace: true })
  }

  const save = (artifact: ArtifactListItemDto) => {
    setFailed(false)
    downloadArtifact(artifact).catch(() => setFailed(true))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PlaceBand icon={<Package size={16} className="text-ink-faint" />} title={t('artifacts.title')} />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <label className="flex items-center gap-2 text-sm text-ink-soft">
          {t('artifacts.filter.label')}
          <select
            value={project ?? ''}
            onChange={(event) => choose(event.target.value)}
            className="rounded-md border border-line bg-surface px-2 py-1 text-sm text-ink"
          >
            <option value="">{t('artifacts.filter.all')}</option>
            <option value={NO_PROJECT_FILTER}>{t('artifacts.project.none')}</option>
            {(projects ?? []).map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>

        {failed || remove.isError || isError ? <Banner tone="critical">{t('artifacts.error')}</Banner> : null}

        {!isPending && artifacts?.length === 0 ? (
          <EmptyState
            icon={<Package size={22} />}
            title={t('artifacts.empty.title')}
            description={t('artifacts.empty.description')}
          />
        ) : null}

        <ul className="flex flex-col divide-y divide-line">
          {(artifacts ?? []).map((artifact) => (
            <li key={artifact.id} className="flex items-center gap-3 py-2.5">
              <FileText size={18} className="shrink-0 text-ink-faint" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm text-ink">{artifact.filename}</p>
                <p className="truncate text-xs text-ink-faint">
                  {[
                    formatBytes(artifact.sizeBytes),
                    new Date(artifact.createdAt).toLocaleDateString(locale()),
                    nameOf(artifact.projectId),
                    artifact.caption,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                {artifact.conversationExists ? null : (
                  <p className="text-xs text-ink-faint">{t('artifacts.conversationGone')}</p>
                )}
              </div>
              {artifact.conversationExists ? (
                <Link
                  to={artifact.projectId ? `/p/${artifact.projectId}/c/${artifact.conversationId}` : `/c/${artifact.conversationId}`}
                  className="hidden text-xs text-ink-soft underline-offset-2 hover:text-ink hover:underline sm:inline"
                >
                  {t('artifacts.openConversation')}
                </Link>
              ) : null}
              <IconButton label={t('artifacts.open')} onClick={() => window.open(artifact.url, '_blank', 'noopener')}><ExternalLink size={16} /></IconButton>
              <IconButton label={t('artifact.save')} onClick={() => save(artifact)}><Download size={16} /></IconButton>
              {artifact.canDelete ? (
                <IconButton label={t('artifacts.delete')} onClick={() => setConfirming(artifact)}><Trash2 size={16} /></IconButton>
              ) : null}
            </li>
          ))}
        </ul>
      </div>

      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        title={t('artifacts.delete.confirm', { name: confirming?.filename ?? '' })}
        confirmLabel={t('artifacts.delete')}
        tone="critical"
        busy={remove.isPending}
        onConfirm={() => {
          if (confirming) remove.mutate(confirming.id, { onSuccess: () => setConfirming(null) })
        }}
      >
        {t('artifacts.delete.description')}
      </ConfirmDialog>
    </div>
  )
}
