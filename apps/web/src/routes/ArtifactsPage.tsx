import { Download, ExternalLink, FileText, Package, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import type { ArtifactListItemDto } from '@solera/protocol'
import { Banner, ConfirmDialog, EmptyState, IconButton, Select } from '@solera/ui'
import { PlaceBand } from '../components/places/PlaceShell'
import { useParamWriter } from '../lib/address'
import { NO_PROJECT_FILTER, useArtifacts, useDeleteArtifact } from '../lib/artifact-list'
import { downloadArtifact } from '../lib/artifacts'
import { conversationPath } from '../lib/conversation-route'
import { formatBytes, formatDate } from '../lib/format'
import { useTranslate } from '../lib/i18n'
import { useProjects } from '../lib/projects'

/** Radix refuse la chaîne vide comme valeur d'option : « tous » a donc la sienne. */
const ALL_PROJECTS = '*'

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
  const [params] = useSearchParams()
  const write = useParamWriter()
  const project = params.get('projet')
  const { data: projects } = useProjects()
  const { data: artifacts, isPending, isError } = useArtifacts(project)
  const remove = useDeleteArtifact()
  const [confirming, setConfirming] = useState<ArtifactListItemDto | null>(null)
  const [failed, setFailed] = useState(false)

  const nameOf = (id: string | null) =>
    id ? (projects?.find((entry) => entry.id === id)?.name ?? t('artifacts.project.unknown')) : t('artifacts.project.none')

  const choose = (value: string) =>
    write((next) => {
      if (value) next.set('projet', value)
      else next.delete('projet')
    }, { replace: true })

  const save = (artifact: ArtifactListItemDto) => {
    setFailed(false)
    downloadArtifact(artifact).catch(() => setFailed(true))
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PlaceBand icon={<Package size={16} className="text-ink-faint" />} title={t('artifacts.title')} />
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
        <Select
          label={t('artifacts.filter.label')}
          value={project ?? ALL_PROJECTS}
          onChange={(value) => choose(value === ALL_PROJECTS ? '' : value)}
          options={[
            { value: ALL_PROJECTS, label: t('artifacts.filter.all') },
            { value: NO_PROJECT_FILTER, label: t('artifacts.project.none') },
            ...(projects ?? []).map((entry) => ({ value: entry.id, label: entry.name })),
          ]}
          className="w-full max-w-xs"
        />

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
                    formatDate(artifact.createdAt),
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
                  to={conversationPath({ id: artifact.conversationId, projectId: artifact.projectId })}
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
