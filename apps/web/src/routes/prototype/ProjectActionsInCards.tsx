import { ArrowLeft } from 'lucide-react'
import { Link, useParams } from 'react-router-dom'
import { HeaderBand } from '../../components/HeaderBand'
import { ProjectPip } from '../../components/places/ProjectPip'
import { useProjects } from '../../lib/projects'
import { ProjectActionsPage } from '../ProjectActionsPage'
import { ProjectSettingsPage } from '../ProjectSettingsPage'

/*
 * PROTOTYPE JETABLE (#352) : les Actions d'un projet sous la bande de la page projet,
 * sans la coque à onglets ; la flèche ramène au projet.
 */
export function ProjectActionsInCards({ view = 'actions' }: { view?: 'actions' | 'settings' }) {
  const { projectId } = useParams()
  const { data: projects } = useProjects()
  const project = projects?.find((entry) => entry.id === projectId)
  return (
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBand gutter="place">
        <h1 className="flex min-w-0 flex-1 items-center gap-2 text-sm font-medium">
          <Link to={`/cartes/${projectId}`} title="Revenir au projet" className="flex shrink-0 items-center text-ink-faint hover:text-ink"><ArrowLeft size={15} /></Link>
          {project ? <ProjectPip project={project} plain className="font-medium text-ink" /> : null}
          <span className="text-ink-faint">· {view === 'actions' ? 'Actions' : 'Réglages'}</span>
        </h1>
      </HeaderBand>
      <div className="min-h-0 flex-1 overflow-auto">
        {view === 'actions' ? <ProjectActionsPage /> : <ProjectSettingsPage />}
      </div>
    </div>
  )
}
