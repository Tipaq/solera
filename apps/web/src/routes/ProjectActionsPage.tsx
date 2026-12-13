import { useParams } from 'react-router-dom'
import { ActionsView } from '../components/automations/ActionsView'

/** L'onglet **Actions** d'un projet : la vue des Actions, pour ce seul projet. */
export function ProjectActionsPage() {
  const { projectId } = useParams()
  if (!projectId) return null
  return <ActionsView scope={{ projectId }} />
}
