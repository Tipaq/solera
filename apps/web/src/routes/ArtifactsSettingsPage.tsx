import { Package, ShieldCheck } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Banner, Button, Card, CardBody, CardHeader, EmptyState } from '@solera/ui'
import { SectionHeader } from '../components/settings/SectionHeader'
import { useArtifactCleanup, useArtifactUsage } from '../lib/artifact-list'
import { formatBytes } from '../lib/format'
import { closeSettings } from '../lib/settings-dialog'
import { pluralOf, useTranslate } from '../lib/i18n'
import { useCurrentUser } from '../lib/session'

/**
 * L'espace que les artefacts occupent, et le ménage à la main.
 *
 * Pas de quota ni de purge automatique : on voit ce que ça pèse, on supprime depuis la
 * page Artefacts, et le ménage ne retire que ce que plus aucun artefact ne lit.
 */
export function ArtifactsSettingsPage() {
  const t = useTranslate()
  const { data: me } = useCurrentUser()
  const isAdmin = me?.isAdmin === true
  const { data: usage } = useArtifactUsage(isAdmin)
  const cleanup = useArtifactCleanup()

  if (!isAdmin) {
    return (
      <EmptyState
        icon={<ShieldCheck size={22} />}
        title={t('sessions.adminOnly.title')}
        description={t('artifactsSettings.adminOnly.description')}
      />
    )
  }

  const saved = usage ? Math.max(0, usage.logicalBytes - (usage.bytes - usage.orphanBytes)) : 0

  return (
    <div className="flex flex-col gap-4">
      <SectionHeader description={t('artifactsSettings.description')} />
      <Card>
        <CardHeader title={t('artifactsSettings.usage.title')} icon={<Package size={16} />} />
        <CardBody>
          {usage ? (
            <div className="flex flex-col gap-3 text-sm">
              <p className="text-ink">
                {t(`artifactsSettings.usage.total.${pluralOf(usage.count)}`, { size: formatBytes(usage.bytes), count: usage.count })}
              </p>
              {saved > 0 ? (
                <p className="text-ink-faint">{t('artifactsSettings.usage.dedup', { size: formatBytes(saved) })}</p>
              ) : null}
              <p className="text-ink-faint">
                {usage.orphanFiles > 0
                  ? t(`artifactsSettings.usage.orphans.${pluralOf(usage.orphanFiles)}`, { count: usage.orphanFiles, size: formatBytes(usage.orphanBytes) })
                  : t('artifactsSettings.usage.noOrphans')}
              </p>
              {cleanup.isError ? <Banner tone="critical">{t('artifacts.error')}</Banner> : null}
              {cleanup.data ? (
                <p className="text-ink-faint">
                  {t(`artifactsSettings.cleanup.done.${pluralOf(cleanup.data.files)}`, { count: cleanup.data.files, size: formatBytes(cleanup.data.bytes) })}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="sm"
                  disabled={usage.orphanFiles === 0 || cleanup.isPending}
                  onClick={() => cleanup.mutate()}
                >
                  {t('artifactsSettings.cleanup')}
                </Button>
                <Link to="/bibliotheque/artefacts" onClick={() => closeSettings()} className="text-sm text-ink-soft underline-offset-2 hover:text-ink hover:underline">
                  {t('artifactsSettings.manage')}
                </Link>
              </div>
            </div>
          ) : null}
        </CardBody>
      </Card>
    </div>
  )
}
