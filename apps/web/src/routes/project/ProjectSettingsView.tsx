import { ArrowLeft } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { HeaderBand } from '../../components/HeaderBand'
import { ProjectPip } from '../../components/places/ProjectPip'
import { useTranslate } from '../../lib/i18n'
import { useProjects } from '../../lib/projects'
import { ProjectSettingsPage } from '../ProjectSettingsPage'

/** Les Paramètres d'un projet (`/cartes/:id/reglages`), sans coque à onglets ; la flèche ramène au projet. */
export function ProjectSettingsView() {
  const t = useTranslate()
  const { projectId } = useParams()
  const { data: projects } = useProjects()
  const project = projects?.find((entry) => entry.id === projectId)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBand gutter="place">
        <h1 className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
          <Link to={`/cartes/${projectId}`} title={t('projectPage.back')} className="flex shrink-0 items-center text-ink-faint hover:text-ink"><ArrowLeft size={15} /></Link>
          {project ? <ProjectPip project={project} plain className="font-medium text-ink" /> : null}
          <span className="text-ink-faint">· {t('projectPage.settings.title')}</span>
        </h1>
      </HeaderBand>
      <div className="min-h-0 flex-1 overflow-auto">
        <ProjectSettingsPage />
      </div>
    </div>
  )
}
