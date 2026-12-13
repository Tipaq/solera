import { cx } from '@solera/ui'
import { relativeDate } from '../../lib/dates'
import { useTranslate } from '../../lib/i18n'
import { STATE_BAR, STATE_LABEL, STATE_TEXT, type TaskProgress, type TaskState } from '../../lib/task-state'

/** Les segments d'une carte mère, du plus avancé au moins avancé ; « à faire » reste le fond. */
const STACK_ORDER: TaskState[] = ['done', 'review', 'in_progress', 'clarify']

/**
 * La barre d'avancement d'une carte ou d'un projet. Une carte mère empile un segment par
 * état de ses feuilles ; une feuille remplit sa part terminée au ton de son état.
 */
export function StackBar({ progress, className }: { progress: TaskProgress; className?: string }) {
  const t = useTranslate()
  if (progress.total === 0) return <span className={cx('block h-1.5 rounded-full bg-surface-high', className)} />
  if (progress.leaf) {
    return (
      <span className={cx('flex h-1.5 overflow-hidden rounded-full bg-surface-high', className)}>
        <span className={STATE_BAR[progress.state === 'todo' ? 'in_progress' : progress.state]} style={{ width: `${(progress.done / progress.total) * 100}%` }} />
      </span>
    )
  }
  return (
    <span className={cx('flex h-1.5 overflow-hidden rounded-full bg-surface-high', className)}>
      {STACK_ORDER.map((state) =>
        progress.byState[state] ? (
          <span
            key={state}
            title={t('cards.stack.segment', { state: t(STATE_LABEL[state]), count: progress.byState[state] })}
            className={STATE_BAR[state]}
            style={{ width: `${(progress.byState[state] / progress.total) * 100}%` }}
          />
        ) : null,
      )}
    </span>
  )
}

/** L'état d'une carte en pastille : le mot, à l'encre de l'état. */
export function StateChip({ state }: { state: TaskState }) {
  const t = useTranslate()
  return <span className={cx('rounded bg-surface-high px-1.5 py-px text-meta font-medium whitespace-nowrap', STATE_TEXT[state])}>{t(STATE_LABEL[state])}</span>
}

/** L'échéance d'une carte, en date relative ; en rouge, et dite, quand elle est passée. */
export function DueText({ dueAt, late }: { dueAt: number | null; late: boolean }) {
  const t = useTranslate()
  if (dueAt === null) return null
  return (
    <span className={cx('text-xs whitespace-nowrap tabular-nums', late ? 'font-medium text-critical' : 'text-ink-faint')}>
      {late ? t('cards.due.late', { date: relativeDate(dueAt) }) : relativeDate(dueAt)}
    </span>
  )
}
