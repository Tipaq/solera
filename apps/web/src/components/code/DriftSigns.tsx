import { ArrowDown, ArrowUp } from 'lucide-react'
import type { ReactNode } from 'react'
import { cx } from '@solera/ui'
import { BEHIND_ALERT } from '../../lib/code-model'
import { useTranslate, pluralOf } from '../../lib/i18n'

/**
 * Où en est une branche face à la base, en signes : ↑ l'avance, ↓ le retard (ambre
 * au-delà de `alert`, `BEHIND_ALERT`), ● les fichiers non commités. `zeros` montre l'avance et le retard même
 * nuls, estompés, pour une colonne ; sinon seuls les signes non nuls, et rien quand tout
 * est à jour. Chaque signe porte sa phrase pour un lecteur d'écran : l'infobulle n'existe
 * pas au doigt.
 */
export function DriftSigns({
  ahead,
  behind,
  dirty = 0,
  zeros = false,
  alert = BEHIND_ALERT.tree,
}: {
  ahead: number
  behind: number
  dirty?: number
  zeros?: boolean
  alert?: number
}) {
  const t = useTranslate()
  const sign = (key: string, icon: ReactNode, count: number, label: string, tone: string) => (
    <span key={key} title={label} className={cx('inline-flex items-center', tone)}>
      <span aria-hidden className="inline-flex items-center">
        {icon}
        {count}
      </span>
      <span className="sr-only">{label}</span>
    </span>
  )
  const quiet = 'text-ink-faint/60'
  const parts: ReactNode[] = []
  if (ahead || zeros) parts.push(sign('a', <ArrowUp size={11} />, ahead, t(`code.drift.ahead.${pluralOf(ahead)}`, { count: ahead }), ahead ? 'text-ink-soft' : quiet))
  if (behind || zeros) {
    const tone = behind > alert ? 'text-caution' : behind ? 'text-ink-soft' : quiet
    parts.push(sign('b', <ArrowDown size={11} />, behind, t(`code.drift.behind.${pluralOf(behind)}`, { count: behind }), tone))
  }
  if (dirty) parts.push(sign('d', '●', dirty, t(`code.drift.dirty.${pluralOf(dirty)}`, { count: dirty }), 'text-caution'))
  if (parts.length === 0) return null
  return <span className="inline-flex items-center gap-2 tabular-nums">{parts}</span>
}
