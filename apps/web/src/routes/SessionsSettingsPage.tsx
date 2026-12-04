import { Cpu } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Card, CardBody, CardHeader } from '@solera/ui'
import { SectionHeader } from '../components/settings/SectionHeader'
import { useTranslate } from '../lib/i18n'

/**
 * Combien de sessions tournent à la fois : plus un nombre à régler (#310). Le serveur
 * en admet une de plus tant que la mémoire disponible peut la loger, celle de la
 * machine ou la limite de son conteneur ; la page le dit, et renvoie à Services, où
 * cette mémoire se lit.
 */
export function SessionsSettingsPage() {
  const t = useTranslate()
  return (
    <div className="flex flex-col gap-4">
      <SectionHeader description={t('sessions.section.description')} />
      <Card>
        <CardHeader title={t('sessions.admission.title')} icon={<Cpu size={16} />} />
        <CardBody>
          <div className="flex flex-col gap-2 text-sm text-ink-soft">
            <p>{t('sessions.admission.rule')}</p>
            <p>{t('sessions.admission.eviction')}</p>
            <p>
              <Link to="/services" className="text-accent hover:underline">{t('sessions.admission.services')}</Link>
            </p>
          </div>
        </CardBody>
      </Card>
    </div>
  )
}
