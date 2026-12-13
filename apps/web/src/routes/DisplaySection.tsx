import { Card, SwitchRow } from '@solera/ui'
import { SectionHeader } from '../components/settings/SectionHeader'
import { useTranslate, type MessageKey } from '../lib/i18n'
import { setDisplay, useDisplaySettings, type DisplayKey } from '../lib/display-settings'

/**
 * *Affichage* : ce que la colonne de gauche montre.
 *
 * Deux listes et une règle : les entrées du menu du compte, puis les détails qui font
 * la densité de la colonne. La règle est écrite en tête parce qu'elle seule rend ces
 * interrupteurs inoffensifs : ce qu'on retire de la colonne reste joignable par la
 * palette. Combien de sessions la colonne montre se règle dans sa liste, plus ici.
 */

interface Toggle {
  name: DisplayKey
  labelKey: MessageKey
  descriptionKey: MessageKey
}

const PLACES: Toggle[] = [
  {
    name: 'skills',
    labelKey: 'display.place.skills',
    descriptionKey: 'display.place.skills.description',
  },
  {
    name: 'services',
    labelKey: 'display.place.services',
    descriptionKey: 'display.place.services.description',
  },
]

const DETAILS: Toggle[] = [
  {
    name: 'activity',
    labelKey: 'display.detail.activity',
    descriptionKey: 'display.detail.activity.description',
  },
  {
    name: 'sessionAge',
    labelKey: 'display.detail.sessionAge',
    descriptionKey: 'display.detail.sessionAge.description',
  },
  {
    name: 'projectDot',
    labelKey: 'display.detail.projectDot',
    descriptionKey: 'display.detail.projectDot.description',
  },
]

export function DisplaySection() {
  const t = useTranslate()
  const values = useDisplaySettings()

  const switches = (toggles: Toggle[]) =>
    toggles.map((toggle) => (
      <SwitchRow
        key={toggle.name}
        checked={values[toggle.name]}
        onCheckedChange={(next) => setDisplay(toggle.name, next)}
        label={t(toggle.labelKey)}
        description={t(toggle.descriptionKey)}
      />
    ))

  return (
    <div className="flex flex-col gap-4">
      <SectionHeader description={t('display.rule')} />

      <section className="flex flex-col gap-2">
        <h3 className="px-1 text-sm font-medium text-ink">{t('display.places')}</h3>
        <Card className="flex flex-col gap-0.5 p-1.5">
          {switches(PLACES)}
        </Card>
      </section>

      <section className="flex flex-col gap-2">
        <h3 className="px-1 text-sm font-medium text-ink">{t('display.details')}</h3>
        <Card className="flex flex-col gap-0.5 p-1.5">{switches(DETAILS)}</Card>
      </section>
    </div>
  )
}
