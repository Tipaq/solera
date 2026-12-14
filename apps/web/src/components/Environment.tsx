import { Container, Monitor, ShieldCheck } from 'lucide-react'
import { environmentKey, environmentServiceId, isConfined, type ExecutionEnvironment } from '@solera/protocol'
import { Link } from 'react-router-dom'
import { Select, Tooltip, cx } from '@solera/ui'
import { useTranslate } from '../lib/i18n'

/**
 * L'environnement d'exécution d'une session : sa chaîne d'outils, et son profil
 * d'isolation (ADR 0001, D1). Le choisir, et le montrer.
 */

/** La clé de son libellé ; `.hint` ajouté, celle de sa ligne d'aide. */
export function labelKey(environment: ExecutionEnvironment) {
  return `environment.${environmentKey(environment)}` as const
}

export function EnvironmentIcon({ environment, size }: { environment: ExecutionEnvironment; size: number }) {
  if (isConfined(environment)) return <ShieldCheck size={size} />
  return environment.toolchain === 'machine' ? <Monitor size={size} /> : <Container size={size} />
}

/**
 * Le choix d'un environnement, parmi ceux que le serveur sait lancer pour ce projet :
 * dans les réglages du projet comme au brouillon d'une session. Un choix seul se montre
 * quand même, désactivé : il dit où la session tournera.
 */
export function EnvironmentSelect({
  value,
  choices,
  onChange,
  disabled,
  className,
  hideLabel,
}: {
  value: ExecutionEnvironment
  choices: ExecutionEnvironment[]
  onChange: (environment: ExecutionEnvironment) => void
  disabled?: boolean
  className?: string
  /** Le libellé est déjà dit à côté (une rangée de réglages) : il ne reste qu'en `aria-label`. */
  hideLabel?: boolean
}) {
  const t = useTranslate()
  // Le réglage courant reste affiché même si le serveur ne le propose plus.
  const options = choices.some((choice) => environmentKey(choice) === environmentKey(value))
    ? choices
    : [value, ...choices]
  return (
    <Select
      label={hideLabel ? undefined : t('environment.label')}
      placeholder={t('environment.label')}
      value={environmentKey(value)}
      onChange={(key) => {
        const next = options.find((choice) => environmentKey(choice) === key)
        if (next) onChange(next)
      }}
      disabled={disabled || options.length < 2}
      className={className}
      options={options.map((choice) => ({
        value: environmentKey(choice),
        label: t(labelKey(choice)),
        icon: <EnvironmentIcon environment={choice} size={16} />,
        hint: t(`${labelKey(choice)}.hint`),
      }))}
    />
  )
}

/**
 * La ligne de Services qui montre l'environnement d'une session : le dev container du
 * projet, ou son propre bac à sable. Null sur l'hôte non confiné, qui n'y a pas de ligne.
 */
export function environmentServicesPath(
  environment: ExecutionEnvironment,
  session: { id: string; projectId: string | null },
): string | null {
  const id =
    environment.toolchain === 'devcontainer' && !isConfined(environment) && session.projectId
      ? environmentServiceId({ kind: 'devcontainer', projectId: session.projectId })
      : isConfined(environment)
        ? environmentServiceId({ kind: 'sandbox', conversationId: session.id })
        : null
  if (!id) return null
  return `/services?${new URLSearchParams({ environment: id, session: session.id }).toString()}`
}

/**
 * La pastille de l'en-tête d'une session : où elle tourne, figé à sa création. Avec
 * `to`, elle mène à sa ligne dans Services.
 */
export function EnvironmentPill({
  environment,
  to,
  className = 'flex',
  inline = false,
}: {
  /** En texte, précédé d'un point, sans fond de pastille : l'en-tête d'une session. */
  inline?: boolean
  environment: ExecutionEnvironment
  to?: string | null
  /** Porte l'affichage : `flex`, ou masquée sous une largeur. */
  className?: string
}) {
  const t = useTranslate()
  const label = t(labelKey(environment))
  const classes = cx(
    inline
      ? "shrink-0 items-center gap-1 text-xs text-ink-faint before:mr-0.5 before:content-['·']"
      : 'shrink-0 items-center gap-1 rounded-md bg-surface-high px-1.5 py-0.5 text-micro text-ink-soft',
    to && 'hover:text-accent',
    className,
  )
  const content = (
    <>
      <EnvironmentIcon environment={environment} size={11} />
      <span className="max-w-40 truncate">{label}</span>
    </>
  )
  const tip = t(to ? 'environment.pill.services' : 'environment.pill.title', { environment: label })
  const pill = to ? (
    <Link to={to} className={classes} title={inline ? undefined : tip}>
      {content}
    </Link>
  ) : (
    <span className={classes} title={inline ? undefined : tip}>
      {content}
    </span>
  )
  // En ligne, l'aide du design system, comme sur les gestes voisins de l'en-tête.
  return inline ? <Tooltip label={tip}>{pill}</Tooltip> : pill
}

/**
 * Le confinement des sessions d'une tâche planifiée ou d'un pilotage (D15, #425) :
 * confinées, en auto mode, ou dans l'environnement du projet, avec demandes ou auto
 * mode. `fallback` est ce que vaut l'absence de choix : confinées pour une tâche,
 * l'environnement du projet pour un pilotage.
 */
export function AutonomousConfinementSelect({
  value,
  fallback,
  onChange,
  disabled,
  className,
}: {
  value: boolean | null
  fallback: boolean
  onChange: (confined: boolean) => void
  disabled?: boolean
  className?: string
}) {
  const t = useTranslate()
  return (
    <Select
      label={t('environment.autonomous.label')}
      placeholder={t('environment.autonomous.label')}
      value={(value ?? fallback) ? 'confined' : 'free'}
      onChange={(choice) => onChange(choice === 'confined')}
      disabled={disabled}
      className={className}
      options={(['confined', 'free'] as const).map((choice) => ({
        value: choice,
        label: t(`environment.autonomous.${choice}`),
        icon: choice === 'confined' ? <ShieldCheck size={16} /> : <Monitor size={16} />,
        hint: t(`environment.autonomous.${choice}.hint`),
      }))}
    />
  )
}
