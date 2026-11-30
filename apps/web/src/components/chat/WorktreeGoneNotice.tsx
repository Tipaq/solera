import { GitMerge } from 'lucide-react'
import { Button } from '@solera/ui'
import { RESUMES_FROM_OTHER_DIRECTORY, type AgentKind } from '@solera/protocol'
import { useTranslate } from '../../lib/i18n'

/**
 * Au-dessus du composer, quand le worktree de la conversation a disparu (cartes #61,
 * #304 et #316).
 *
 * Le cas courant est un arbre libéré après la fusion de sa branche, par Solera ou par
 * un merge avec `--delete-branch`. Rien n'est en panne : le prochain message le recrée
 * au même chemin, sur une branche de suite. D'où une ligne neutre, sans encadré ni
 * teinte, qui le dit. Les deux autres issues restent, en gestes discrets : *Continuer à
 * la racine*, et *Archiver*, le travail étant livré. Quand le CLI ne reprend pas sa
 * session depuis la racine, une seconde ligne le dit avant le clic.
 */
export function WorktreeGoneNotice({
  agent,
  canAct,
  pending,
  error,
  onArchive,
  onContinue,
}: {
  agent: AgentKind
  /** Faux pour qui lit un fil partagé sans en être le propriétaire. */
  canAct: boolean
  pending: boolean
  error?: string
  onArchive: () => void
  onContinue: () => void
}) {
  const t = useTranslate()
  const keepsSession = RESUMES_FROM_OTHER_DIRECTORY[agent]

  return (
    <div role="status" data-worktree-gone className="flex flex-col gap-1 px-1 text-sm">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <p className="flex min-w-0 flex-1 basis-64 items-start gap-2 text-ink-soft">
          <GitMerge size={16} className="mt-0.5 shrink-0 text-ink-faint" aria-hidden />
          <span>{t('conversation.worktreeGone.title')}</span>
        </p>
        {canAct ? (
          <div className="flex shrink-0 gap-1">
            <Button
              size="sm"
              variant="ghost"
              disabled={pending}
              title={keepsSession ? t('conversation.worktreeGone.keepsSession') : undefined}
              onClick={onContinue}
            >
              {t('conversation.worktreeGone.continue')}
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={onArchive}>
              {t('conversation.worktreeGone.archive')}
            </Button>
          </div>
        ) : null}
      </div>
      {canAct && !keepsSession ? (
        <p className="pl-6 text-xs text-ink-faint">{t('conversation.worktreeGone.newSession')}</p>
      ) : null}
      {error ? <p className="pl-6 text-xs text-critical">{error}</p> : null}
    </div>
  )
}
