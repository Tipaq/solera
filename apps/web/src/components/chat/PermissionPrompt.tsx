import { ShieldQuestion } from 'lucide-react'
import { memo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { taskGrantFor } from '@solera/protocol'
import type { PermissionItem } from '../../lib/chat-fold'
import { decidePermission, useConversation } from '../../lib/conversations'
import { queryKeys } from '../../lib/query-keys'
import { useTranslate } from '../../lib/i18n'
import { permissionTarget } from '../../lib/session-request-summary'
import { Badge, Button, cx } from '@solera/ui'
import { HighlightedCode } from './HighlightedCode'

export const PermissionPrompt = memo(function PermissionPrompt({
  conversationId,
  permission,
  canDecide,
}: {
  conversationId: string
  permission: PermissionItem
  canDecide: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const t = useTranslate()
  const queryClient = useQueryClient()
  // Un tir de tâche planifiée peut garder l'accord pour ses tirs suivants (#689), quand
  // l'appel a une cible exacte : jamais tout le shell ni toutes les éditions.
  const scheduleId = useConversation(conversationId).data?.scheduleId ?? null
  const durable = scheduleId !== null && taskGrantFor(permission.toolName, permission.input) !== null

  const STATUS_LABEL: Record<Exclude<PermissionItem['status'], 'pending'>, string> = {
    allowed: t('permission.status.allowed'),
    denied: t('permission.status.denied'),
    expired: t('permission.status.expired'),
  }

  const decide = async (decision: 'allowed' | 'denied', scope: 'once' | 'session' | 'task') => {
    setBusy(true)
    setError(null)
    try {
      await decidePermission(conversationId, permission.id, decision, scope)
      if (scope === 'task') void queryClient.invalidateQueries({ queryKey: queryKeys.actions.all })
    } catch (err) {
      // L'événement `permission.resolved` viendra du serveur : on n'anticipe pas
      // l'état ici, sinon l'affichage cesserait d'être un pur fold du journal.
      setError(err instanceof Error ? err.message : t('permission.error.generic'))
      setBusy(false)
    }
  }

  const summary = permissionTarget(permission.input)

  return (
    <div
      className={cx(
        'rounded-lg border p-3',
        permission.status === 'pending'
          ? 'border-accent bg-accent-wash/40 shadow-card'
          : 'border-line bg-surface/60',
      )}
    >
      <div className="flex items-start gap-2.5">
        <ShieldQuestion size={16} className="mt-0.5 shrink-0 text-accent" />
        <div className="min-w-0 flex-1">
          {/* Le titre du CLI décrit l'action et sa raison ; le repli reconstruit une
              phrase à partir du seul nom de l'outil, faute de mieux. */}
          <p className="text-sm font-medium">
            {permission.title ??
              (permission.status === 'pending'
                ? t('permission.title.pending', { tool: permission.toolName })
                : t('permission.title.past', { tool: permission.toolName }))}
          </p>
          {permission.description ? (
            <p className="mt-0.5 text-xs text-ink-soft">{permission.description}</p>
          ) : null}
          {summary ? (
            <HighlightedCode
              code={summary.content}
              language={summary.language}
              wrap
              className="mt-1.5 max-h-40 overflow-auto rounded-md border border-line bg-sunken p-2 font-mono text-xs"
            />
          ) : null}
        </div>
        {permission.status !== 'pending' ? (
          <Badge tone={permission.status === 'allowed' ? 'positive' : 'neutral'}>
            {STATUS_LABEL[permission.status]}
          </Badge>
        ) : null}
      </div>

      {permission.status === 'pending' && canDecide ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => void decide('allowed', 'once')}>
            {t('permission.allow')}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={() => void decide('allowed', 'session')}
          >
            {t('permission.allowSession')}
          </Button>
          {durable ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              title={t('permission.allowTaskHint')}
              onClick={() => void decide('allowed', 'task')}
            >
              {t('permission.allowTask')}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="danger"
            disabled={busy}
            onClick={() => void decide('denied', 'once')}
          >
            {t('permission.deny')}
          </Button>
        </div>
      ) : null}

      {permission.status === 'pending' && !canDecide ? (
        <p className="mt-2 text-xs text-ink-faint">{t('permission.ownerOnly')}</p>
      ) : null}

      {error ? <p className="mt-2 text-xs text-critical">{error}</p> : null}
    </div>
  )
})
