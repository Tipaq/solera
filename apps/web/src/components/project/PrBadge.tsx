import { GitMerge, GitPullRequest, GitPullRequestDraft } from 'lucide-react'
import type { ProjectPullRequestDto, PullRequestBadgeState } from '@solera/protocol'
import { cx, type StatusTone } from '@solera/ui'
import { useTranslate, type MessageKey } from '../../lib/i18n'

/**
 * Le mot et le ton de chaque état d'une PR : la seule table (#342). Les checks en cours
 * sont accent, ce qui tourne ; « fusionnée » prend le ton de la boucle (`--color-loop`),
 * pas un jeton de plus (tranché par Tim le 2026-10-25).
 */
const LOOK: Record<PullRequestBadgeState, { word: MessageKey; tone: StatusTone; pill: string; text: string }> = {
  draft: { word: 'code.pr.draft', tone: 'neutral', pill: 'bg-sunken text-ink-soft', text: 'text-ink-faint' },
  checks: { word: 'code.pr.checks', tone: 'accent', pill: 'bg-accent-wash text-accent', text: 'text-accent' },
  failing: { word: 'code.pr.failing', tone: 'critical', pill: 'bg-critical/12 text-critical', text: 'text-critical' },
  ready: { word: 'code.pr.ready', tone: 'positive', pill: 'bg-positive/12 text-positive', text: 'text-positive' },
  // Le point d'un `PanelStatusIcon` n'a pas la boucle : une PR fusionnée y est au repos.
  merged: { word: 'code.pr.merged', tone: 'neutral', pill: 'bg-loop/12 text-loop', text: 'text-loop' },
}

/** Le mot d'un état de PR. */
export function prWord(state: PullRequestBadgeState): MessageKey {
  return LOOK[state].word
}

/** Le ton d'un état de PR, pour le point d'un `PanelStatusIcon`. */
export function prTone(state: PullRequestBadgeState): StatusTone {
  return LOOK[state].tone
}

/** L'état d'une PR en mot, à sa couleur. */
export function PrStateWord({ state, className }: { state: PullRequestBadgeState; className?: string }) {
  const t = useTranslate()
  return <span className={cx(LOOK[state].text, className)}>{t(LOOK[state].word)}</span>
}

const REVIEW: Partial<Record<NonNullable<ProjectPullRequestDto['review']>, MessageKey>> = {
  reviewing: 'projectActivity.pr.review.reviewing',
  changes: 'projectActivity.pr.review.changes',
  approved: 'projectActivity.pr.review.approved',
  to_merge: 'projectActivity.pr.review.approved',
  escalated: 'projectActivity.pr.review.escalated',
  merge_failed: 'projectActivity.pr.review.mergeFailed',
}

/** Ce que le badge sait d'une PR : le numéro et l'état, le reste quand la forge l'a dit. */
export type PrBadgePr = { number: number; state: PullRequestBadgeState; url?: string | null } & Partial<
  Pick<ProjectPullRequestDto, 'title' | 'checks' | 'review'>
>

/**
 * Le badge d'une PR, le seul : l'icône, `#N` et l'état en un mot, à la teinte de l'état.
 * Le survol dit ce que le mot résume quand on le sait : le titre, les checks tombés par
 * leur nom, et la revue de Solera s'il y en a une.
 *
 * `linked` en fait un lien vers la forge quand on en connaît l'adresse ; le clic ne
 * remonte pas à la ligne qui le porte. Sans `linked`, il ne mène nulle part : sur une
 * ligne qui est déjà un lien, un lien dans un lien n'est pas du HTML valide.
 *
 * `compact` : le numéro seul, l'état dit par la couleur, l'infobulle et le lecteur
 * d'écran — pour une colonne étroite.
 */
export function PrBadge({ pr, linked = false, compact = false, className }: { pr: PrBadgePr; linked?: boolean; compact?: boolean; className?: string }) {
  const t = useTranslate()
  const word = t(LOOK[pr.state].word)
  const Icon = pr.state === 'merged' ? GitMerge : pr.state === 'draft' ? GitPullRequestDraft : GitPullRequest
  const review = pr.review ? REVIEW[pr.review] : undefined
  const detail = [
    pr.title ? t('projectActivity.pr.title', { number: pr.number, title: pr.title }) : null,
    pr.checks && pr.checks.failed.length > 0
      ? t('projectActivity.pr.failedChecks', { names: pr.checks.failed.join(', ') })
      : pr.checks && pr.checks.pending > 0
        ? t('projectActivity.pr.pendingChecks', { count: pr.checks.pending })
        : null,
    review ? t(review) : null,
  ]
    .filter(Boolean)
    .join('\n')
  const shape = cx(
    'inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-xs whitespace-nowrap',
    LOOK[pr.state].pill,
    className,
  )
  const body = (
    <>
      {compact ? null : <Icon size={12} aria-hidden className="shrink-0" />}
      <span className="font-mono tabular-nums">#{pr.number}</span>
      <span className={compact ? 'sr-only' : 'truncate'}>{word}</span>
    </>
  )
  const title = detail || (compact ? word : undefined)
  if (!linked || !pr.url) return <span title={title} className={shape}>{body}</span>
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      title={title}
      onClick={(event) => event.stopPropagation()}
      className={cx(shape, 'hover:underline focus-visible:outline-2 focus-visible:outline-accent')}
    >
      {body}
    </a>
  )
}
