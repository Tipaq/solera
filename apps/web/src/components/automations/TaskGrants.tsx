import { X } from 'lucide-react'
import type { TaskGrantDto } from '@solera/protocol'
import { EmptyLine, IconButton } from '@solera/ui'
import { formatDateTime } from '../../lib/format'
import { useTranslate } from '../../lib/i18n'

/**
 * Les accords durables d'une tâche (#689) : les « Toujours pour cette tâche » donnés
 * pendant ses tirs, rejoués aux suivants. Chacun dit l'outil et sa cible exacte, et se
 * révoque d'un clic : la demande suivante, celle d'un tir en cours comprise, est de
 * nouveau posée.
 */
export function TaskGrantList({
  grants,
  timeZone,
  revoking,
  onRevoke,
}: {
  grants: TaskGrantDto[]
  timeZone: string
  /** L'accord dont la révocation part ; ses voisins restent révocables. */
  revoking: string | null
  onRevoke: (grant: TaskGrantDto) => void
}) {
  const t = useTranslate()
  if (grants.length === 0) return <EmptyLine>{t('actionDetail.grants.empty')}</EmptyLine>
  return (
    <ul className="flex flex-col gap-1.5">
      {grants.map((grant) => (
        <li key={grant.id} className="flex min-w-0 items-center gap-2 rounded-md bg-surface/70 px-2.5 py-1.5">
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-baseline gap-2 text-sm">
              <span className="shrink-0 font-medium text-ink">{grant.toolName}</span>
              <code className="truncate font-mono text-xs text-ink-soft">{grant.match ?? t('actionDetail.grants.wholeTool')}</code>
            </span>
            <span className="text-xs text-ink-faint">{formatDateTime(grant.grantedAt, { timeZone })}</span>
          </span>
          <IconButton
            label={t('actionDetail.grants.revoke', { tool: grant.toolName })}
            size="sm"
            disabled={revoking === grant.id}
            onClick={() => onRevoke(grant)}
          >
            <X size={14} />
          </IconButton>
        </li>
      ))}
    </ul>
  )
}
