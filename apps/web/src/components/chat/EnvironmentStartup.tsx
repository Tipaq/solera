import { CircleCheck, CircleX, TriangleAlert } from 'lucide-react'
import { memo } from 'react'
import { FoldLine, Spinner, cx } from '@solera/ui'
import type { StartupItem, StartupStepItem } from '../../lib/chat-fold'
import { formatDuration } from '../../lib/format'
import { useTranslate, type MessageKey, type Translate } from '../../lib/i18n'
import { useNow } from '../../lib/now'

/** Les détails qu'on traduit ; les autres (le nom d'une commande de cycle de vie) restent tels quels. */
const DETAILS: Record<string, MessageKey> = {
  pulled: 'environment.detail.pulled',
  built: 'environment.detail.built',
  present: 'environment.detail.present',
  created: 'environment.detail.created',
  reused: 'environment.detail.reused',
  cached: 'environment.detail.cached',
}

/**
 * Le démarrage de l'environnement d'une session (#743) : une ligne par étape, qui se
 * coche avec sa durée, et se déplie sur ce qu'elle a écrit. L'étape en cours montre sa
 * dernière ligne et le temps qu'elle prend ; celle qui a échoué, sa raison.
 */
export const EnvironmentStartup = memo(function EnvironmentStartup({ item }: { item: StartupItem }) {
  const t = useTranslate()
  const now = useNow(item.status === 'running')
  // Le conteneur de la session ne se distingue que si celui du projet a démarré aussi.
  const both = item.steps.some((step) => step.scope === 'project' && step.step !== 'cli') && item.steps.some((step) => step.scope === 'session' && step.step !== 'agent')
  const total = item.steps.reduce((sum, step) => sum + (step.durationMs ?? (step.status === 'running' ? now - step.startedAt : 0)), 0)
  return (
    <div className="rounded-lg border border-line bg-surface/60 px-3 py-2">
      <p className="flex items-center gap-2 text-xs font-medium text-ink-faint">
        <span className="min-w-0 flex-1 truncate">{t(`environment.startup.${item.status}`)}</span>
        <span className="shrink-0 tabular-nums">{formatDuration(total, 'seconds', t)}</span>
      </p>
      <ul className="mt-1">
        {item.steps.map((step) => (
          <StepLine key={`${step.scope}:${step.step}`} step={step} now={now} sessionTag={both && step.scope === 'session' && step.step !== 'agent'} t={t} />
        ))}
      </ul>
    </div>
  )
})

function StepLine({ step, now, sessionTag, t }: { step: StartupStepItem; now: number; sessionTag: boolean; t: Translate }) {
  const elapsed = step.durationMs ?? now - step.startedAt
  const known = step.detail ? DETAILS[step.detail] : undefined
  const detail = known ? t(known) : (step.detail ?? null)
  const meta = [detail, formatDuration(elapsed, 'precise', t), step.status === 'running' ? step.line : step.message].filter(Boolean).join(' · ')
  return (
    <FoldLine
      title={
        <span className="flex items-center gap-2">
          <StepIcon status={step.status} t={t} />
          <span className={cx(step.status === 'failed' && 'text-critical', step.status === 'warning' && 'text-caution')}>
            {t(`environment.step.${step.step}`)}
            {sessionTag ? <span className="text-ink-faint"> · {t('environment.scope.session')}</span> : null}
          </span>
        </span>
      }
      meta={meta}
    >
      {step.output || step.message ? (
        <pre className="max-h-80 overflow-auto text-xs whitespace-pre-wrap break-words">
          {[step.output, step.status === 'failed' || step.status === 'warning' ? step.message : null].filter(Boolean).join('\n')}
        </pre>
      ) : null}
    </FoldLine>
  )
}

function StepIcon({ status, t }: { status: StartupStepItem['status']; t: Translate }) {
  if (status === 'running') return <Spinner tone="accent" label={t('environment.status.running')} />
  if (status === 'failed') return <CircleX size={14} className="shrink-0 text-critical" aria-label={t('environment.status.failed')} />
  if (status === 'warning') return <TriangleAlert size={14} className="shrink-0 text-caution" aria-label={t('environment.status.warning')} />
  return <CircleCheck size={14} className="shrink-0 text-ink-faint" aria-label={t('environment.status.done')} />
}
