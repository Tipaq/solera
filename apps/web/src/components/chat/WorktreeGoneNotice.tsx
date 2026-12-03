import { FolderX } from 'lucide-react'
import { Button, cx } from '@solera/ui'
import { RESUMES_FROM_OTHER_DIRECTORY, type AgentKind } from '@solera/protocol'
import { useTranslate } from '../../lib/i18n'

/**
 * La marque d'un fil dont le worktree a disparu, la seule (#342) : dans l'aperçu d'une
 * session et en tête du bandeau ; la colonne, qui a des pastilles, en fait un anneau du
 * même ton. Caution partout (tranché par Tim le 2026-12-03) : rien n'est en panne, mais le
 * fil ne travaille plus là où il travaillait. `decorative` quand le texte d'à côté le dit
 * déjà.
 */
export function WorktreeGoneMark({ size = 12, decorative = false, className }: { size?: number; decorative?: boolean; className?: string }) {
  const t = useTranslate()
  const label = t('conversation.worktreeGone.marker')
  return (
    <span
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : label}
      title={decorative ? undefined : label}
      className={cx('inline-flex shrink-0 text-caution', className)}
      data-worktree-gone-marker={decorative ? undefined : ''}
    >
      <FolderX size={size} />
    </span>
  )
}

/**
 * Au-dessus du composer, quand le worktree de la conversation a disparu (cartes #61,
 * #304 et #316).
 *
 * Le cas courant est un arbre libéré après la fusion de sa branche, par Solera ou par
 * un merge avec `--delete-branch`. Rien n'est en panne : le prochain message le recrée
 * au même chemin, sur une branche de suite. D'où une ligne sans encadré ni teinte, qui
 * le dit ; seule sa marque est caution, comme partout où un worktree a disparu. Les deux autres issues restent, en gestes discrets : *Continuer à
 * la racine*, et *Archiver*, le travail étant livré. Une seconde ligne, discrète, dit
 * avant le clic si le CLI garde sa session à la racine : une infobulle n'existe pas au
 * doigt.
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
          <WorktreeGoneMark size={16} decorative className="mt-0.5" />
          <span>{t('conversation.worktreeGone.title')}</span>
        </p>
        {canAct ? (
          <div className="flex shrink-0 gap-1">
            <Button size="sm" variant="ghost" disabled={pending} onClick={onContinue}>
              {t('conversation.worktreeGone.continue')}
            </Button>
            <Button size="sm" variant="ghost" disabled={pending} onClick={onArchive}>
              {t('conversation.worktreeGone.archive')}
            </Button>
          </div>
        ) : null}
      </div>
      {canAct ? (
        <p className="pl-6 text-xs text-ink-faint">
          {keepsSession ? t('conversation.worktreeGone.keepsSession') : t('conversation.worktreeGone.newSession')}
        </p>
      ) : null}
      {error ? <p className="pl-6 text-xs text-critical">{error}</p> : null}
    </div>
  )
}
