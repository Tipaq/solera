import { ShieldCheck } from 'lucide-react'
import type { DevcontainerTrustDto } from '@solera/protocol'
import { Banner, Button } from '@solera/ui'
import { useTranslate } from '../../lib/i18n'

/**
 * La demande de confiance du `devcontainer.json` du dépôt (#402) : démarrer le dev
 * container exécute ce qu'il dit, `initializeCommand` sur l'hôte même. Elle montre les
 * fichiers lus et ce qui touche l'hôte, et se redemande dès que l'un d'eux change.
 */
export function DevcontainerTrust({
  trust,
  pending = false,
  error = null,
  onTrust,
}: {
  trust: DevcontainerTrustDto
  pending?: boolean
  error?: string | null
  onTrust: (hash: string) => void
}) {
  const t = useTranslate()
  if (trust.trusted) {
    return (
      <p className="flex items-center gap-1.5 text-ink-faint">
        <ShieldCheck size={14} className="shrink-0 text-positive" />
        {trust.trustedBy
          ? t('project.devcontainer.trust.trustedBy', { name: trust.trustedBy })
          : t('project.devcontainer.trust.trusted')}
      </p>
    )
  }
  return (
    <div className="flex flex-col gap-2">
      <Banner tone="caution">
        {trust.trustedHash ? t('project.devcontainer.trust.changed') : t('project.devcontainer.trust.ask')}
      </Banner>
      <div className="flex flex-col gap-1">
        <span className="text-ink-faint">{t('project.devcontainer.trust.files')}</span>
        <ul className="flex flex-col gap-0.5 font-mono text-code text-ink-soft">
          {trust.files.map((file) => (
            <li key={file} className="break-all">{file}</li>
          ))}
        </ul>
      </div>
      {trust.hostEntries.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-ink-faint">{t('project.devcontainer.trust.host')}</span>
          <ul className="flex flex-col gap-0.5 font-mono text-code text-ink">
            {trust.hostEntries.map((entry) => (
              <li key={entry.key} className="break-all">
                <span className="text-ink-soft">{entry.key}</span> {entry.value}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? <Banner>{error}</Banner> : null}
      <div>
        <Button variant="secondary" icon={<ShieldCheck size={16} />} disabled={pending} onClick={() => onTrust(trust.hash)}>
          {t('project.devcontainer.trust.action')}
        </Button>
      </div>
    </div>
  )
}
