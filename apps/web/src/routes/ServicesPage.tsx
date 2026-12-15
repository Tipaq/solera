import { ArrowUpRight, Bot, ChevronDown, CircleHelp, Eraser, FileText, Hammer, Play, RotateCw, Server, Square, SquareTerminal, Unplug, X } from 'lucide-react'
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import {
  DEVCONTAINER_ENVIRONMENT,
  MACHINE_WORKSPACE_ENVIRONMENT,
  nearMemoryLimit,
  type ServiceAppAction,
  type ServiceAppDto,
  type ServiceDto,
  type ServiceEnvironmentAction,
  type ServiceEnvironmentDto,
  type ForwardedPortDto,
} from '@solera/protocol'
import { EnvironmentIcon } from '../components/Environment'
import { PortLink } from '../components/automations/session-works/parts'
import { HeaderBand } from '../components/HeaderBand'
import { Badge, Banner, Button, ConfirmDialog, EmptyLine, EmptyState, IconButton, InlineLoading, cx } from '@solera/ui'
import { formatAge, formatBytes, formatIn, formatTimestamp } from '../lib/format'
import { useEnvironmentLog, useServiceAppControl, useServiceEnvironmentAction, useServices, useStopService } from '../lib/services'
import { conversationPath } from '../lib/conversation-route'
import { SystemLoad, type LoadConsumer } from '../components/services/SystemLoad'
import { useTranslate, type MessageKey } from '../lib/i18n'
import { projectPageHref } from '../lib/hrefs'

type Attributed = Pick<ServiceDto, 'projectId' | 'projectName' | 'conversationId' | 'conversationTitle' | 'origin'> & {
  /** Le pod partagé des sessions hors projet (#731) : à personne, il a sa propre pastille. */
  sharedPod?: boolean
}

export function ServicesPage() {
  const t = useTranslate()
  const [chosen, setChosen] = useState('all')
  const query = useServices()
  const stop = useStopService()
  const control = useServiceAppControl()
  const operate = useServiceEnvironmentAction()
  const [confirming, setConfirming] = useState<{ environment: ServiceEnvironmentDto; action: ServiceEnvironmentAction } | null>(null)
  const scannedAt = query.data?.scannedAt ?? Date.now()
  const services = query.data?.services ?? []
  const apps = query.data?.apps ?? []
  const environments = query.data?.environments ?? []
  /**
   * La pastille d'environnement d'une session mène ici : `?environment=` désigne sa
   * ligne, `?session=` la retrouve parmi celles qui font tourner la session.
   */
  const [params] = useSearchParams()
  const target = environments.find((environment) => environment.id === params.get('environment'))
    ?? environments.find((environment) => environment.sessions.some((session) => session.conversationId === params.get('session')))
  const targetId = target?.id ?? null
  useEffect(() => {
    if (targetId) document.getElementById(environmentAnchor(targetId))?.scrollIntoView({ block: 'center' })
  }, [targetId])
  /**
   * Le filtre vaut pour toutes les listes : ses pastilles se construisent sur leur
   * réunion, avec le nombre de lignes de chacune. Hors projet, deux cas qui ne se
   * confondent pas : une conversation sans projet, dont on connaît l'auteur, et une
   * origine que Solera n'a pas pu retrouver (l'admin seul la voit).
   */
  const owners: Attributed[] = [
    ...apps,
    ...services.filter((entry) => entry.kind !== 'helper'),
    ...environments.map(environmentAttribution),
  ]
  const bucketOf = (entry: Attributed) => entry.sharedPod ? 'shared' : entry.projectId ?? (entry.conversationId ? 'none' : 'unknown')
  const buckets = new Map<string, { label: string; count: number }>()
  for (const entry of owners) {
    const key = bucketOf(entry)
    const label = entry.projectName
      ?? t(key === 'shared' ? 'services.sharedPod' : key === 'none' ? 'services.noProject' : 'services.unknownOrigin')
    buckets.set(key, { label, count: (buckets.get(key)?.count ?? 0) + ('kind' in entry && entry.kind === 'launcher' ? 0 : 1) })
  }
  const rank = (key: string) => key === 'unknown' ? 2 : key === 'none' || key === 'shared' ? 1 : 0
  const chips = [...buckets.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[1].label.localeCompare(b[1].label))
  // Un projet dont le dernier service vient de s'arrêter n'a plus de pastille : la vue
  // retombe sur tout, plutôt que sur un filtre qu'on ne pourrait plus voir ni défaire.
  const project = buckets.has(chosen) ? chosen : 'all'
  const inProject = (entry: Attributed) => project === 'all' || bucketOf(entry) === project

  const filteredApps = apps.filter(inProject)
  const filteredEnvironments = environments.filter((environment) => inProject(environmentAttribution(environment)))
  /**
   * Une session ou un terminal qui tourne dans un environnement se range sous lui, pas
   * dans « Agents et terminaux » : son lanceur sur l'hôte n'est que le client de
   * `docker exec` ou de bwrap.
   */
  const launcherEnvironment = (launcher: ServiceDto) => environments.find((environment) =>
    (launcher.origin === 'agent' && environment.sessions.some((session) => session.conversationId === launcher.conversationId))
    || environment.terminals.some((terminal) => terminal.pid === launcher.pid))
  // Une commande suit son lanceur dans le filtre : c'est lui qui porte le projet à l'écran.
  const allLaunchers = services.filter((entry) => entry.kind === 'launcher')
  const launchers = allLaunchers.filter((entry) => inProject(entry) && !launcherEnvironment(entry))
  const byLauncher = new Map<number, ServiceDto[]>()
  for (const entry of services) {
    if (entry.launcherPid === null) continue
    byLauncher.set(entry.launcherPid, [...(byLauncher.get(entry.launcherPid) ?? []), entry])
  }
  // Une commande dont le lanceur n'est pas visible garde sa place, sous son propre projet.
  const stray = services.filter((entry) => entry.kind === 'command' && entry.launcherPid !== null
    && !services.some((launcher) => launcher.pid === entry.launcherPid) && inProject(entry))
  const detached = services.filter((entry) => entry.kind === 'detached' && inProject(entry))
  const commands = launchers.flatMap((launcher) => (byLauncher.get(launcher.pid) ?? []).filter((entry) => entry.kind === 'command'))
  const total = filteredEnvironments.length + filteredApps.length + commands.length + stray.length + detached.length
  const nothing = total === 0 && launchers.length === 0
  const busy = stop.isPending || control.isPending || operate.isPending
  const act = (environment: ServiceEnvironmentDto, action: ServiceEnvironmentAction) => {
    // Rien à prévenir : personne ne s'en sert, et l'action ne détruit rien.
    const used = environment.sessions.length + environment.terminals.length > 0 || environment.vscodeAttached
    if (used || action === 'rebuild' || action === 'reset-data') setConfirming({ environment, action })
    else operate.mutate({ id: environment.id, action })
  }

  /**
   * Ce que Solera fait tourner, pour la barre de la machine, tous projets confondus : la
   * machine ne se filtre pas. Un agent compte avec ses outils (serveurs MCP), comme sur
   * sa ligne ; ses commandes comptent à part, chacune sous son nom.
   */
  const consumers: LoadConsumer[] = [
    // Un bac à sable compte déjà dans ses processus, un conteneur non : Docker le tient.
    // Un pod de projet (Kubernetes) tourne hors du conteneur de Solera : il n'y pèse pas.
    ...environments.filter((environment) => environment.kind === 'devcontainer' && environment.engine !== 'kubernetes').map((environment) => ({
      id: environment.id,
      label: environment.name ?? t('services.environment.kind.devcontainer'),
      memoryBytes: environment.memoryBytes ?? 0,
      cpu: environment.cpu,
    })),
    ...apps.map((app) => ({ id: app.id, label: appName(app.unit), memoryBytes: app.memoryBytes ?? 0, cpu: app.cpu })),
    ...services.filter((entry) => entry.kind === 'launcher').map((launcher) => {
      const helpers = services.filter((entry) => entry.kind === 'helper' && entry.launcherPid === launcher.pid)
      return {
        id: launcher.id,
        label: launcher.conversationTitle ?? t(launcher.origin === 'terminal' ? 'services.launcher.terminal' : 'services.launcher.agent'),
        memoryBytes: launcher.memoryBytes + helpers.reduce((sum, helper) => sum + helper.memoryBytes, 0),
        cpu: (launcher.cpu ?? 0) + helpers.reduce((sum, helper) => sum + (helper.cpu ?? 0), 0),
      }
    }),
    ...services.filter((entry) => entry.kind === 'command' || entry.kind === 'detached')
      .map((entry) => ({ id: entry.id, label: shortCommand(entry.command ?? entry.name), memoryBytes: entry.memoryBytes, cpu: entry.cpu })),
  ]

  // Pas de filtre pour un seul projet : il n'y aurait rien à choisir.
  const filter = chips.length > 1 ? (
    <div role="radiogroup" aria-label={t('services.filter')} className="flex flex-wrap gap-1.5">
      {[['all', { label: t('services.allProjects'), count: 0 }] as const, ...chips].map(([key, chip]) => (
        <button
          key={key}
          type="button"
          role="radio"
          aria-checked={project === key}
          onClick={() => setChosen(key)}
          className={cx(
            'flex h-9 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors pointer-coarse:h-11',
            project === key ? 'border-accent bg-accent-wash text-ink' : 'border-line text-ink-soft hover:border-line-strong hover:bg-surface-high',
          )}
        >
          {chip.label}
          {key === 'all' ? null : <span className="tabular-nums text-ink-faint">{chip.count}</span>}
        </button>
      ))}
    </div>
  ) : null

  return (
    <Cores.Provider value={query.data?.system?.cores ?? 1}>
    <div className="flex h-full min-h-0 flex-col">
      <HeaderBand>
        <Server size={16} className="shrink-0 text-ink-faint" />
        <h1 className="truncate text-sm font-medium">{t('services.title')}</h1>
        {query.data?.supported ? <Badge>{total}</Badge> : null}
        {/* Pas de bouton d'actualisation : la liste se relit toutes les 5 secondes. */}
      </HeaderBand>
      <div className="min-h-0 flex-1 overflow-y-auto p-4 md:p-6">
        <div className="mx-auto flex max-w-4xl flex-col gap-6">
          {query.data?.system ? <SystemLoad system={query.data.system} consumers={consumers} /> : null}
          {filter}
          {query.error ? <Banner>{t('services.loadError')} {query.error.message}</Banner> : null}
          {stop.error ? <Banner>{stop.error.message}</Banner> : null}
          {control.error ? <Banner>{control.error.message}</Banner> : null}
          {operate.error ? <Banner>{operate.error.message}</Banner> : null}
          {query.isPending ? <InlineLoading>{t('services.loading')}</InlineLoading>
            : query.data && !query.data.supported ? <EmptyState icon={<Server size={22} />} title={t('services.unsupported')} />
              : query.data && nothing ? <EmptyState icon={<Server size={22} />} title={t('services.empty')} description={t('services.emptyHint')} />
                : query.data ? (
                  <>
                    {filteredEnvironments.length ? (
                      <Section id="services-environments" title={t('services.environments.title')} count={filteredEnvironments.length} help={t('services.environments.description')}>
                        <List>
                          {filteredEnvironments.map((environment) => (
                            <EnvironmentGroup key={environment.id} environment={environment} highlighted={environment.id === targetId}
                              launchers={allLaunchers.filter((launcher) => launcherEnvironment(launcher)?.id === environment.id)}
                              byLauncher={byLauncher} scannedAt={scannedAt} busy={busy}
                              onAction={(action) => act(environment, action)} onStop={(id) => stop.mutate(id)} />
                          ))}
                        </List>
                      </Section>
                    ) : null}
                    <Section id="services-apps" title={t('services.apps.title')} count={filteredApps.length} help={t('services.apps.description')}>
                      {filteredApps.length ? (
                        <List>
                          {filteredApps.map((app) => (
                            <AppRow key={app.id} app={app} scannedAt={scannedAt} busy={busy}
                              onAction={(action) => control.mutate({ id: app.id, action })} />
                          ))}
                        </List>
                      ) : <EmptyLine>{t('services.apps.empty')}</EmptyLine>}
                    </Section>
                    <Section id="services-launchers" title={t('services.launchers.title')} count={commands.length + stray.length} help={t('services.launchers.description')}>
                      {launchers.length || stray.length ? (
                        <List>
                          {launchers.map((launcher) => (
                            <LauncherGroup key={launcher.id} launcher={launcher} entries={byLauncher.get(launcher.pid) ?? []}
                              scannedAt={scannedAt} busy={busy} onStop={(id) => stop.mutate(id)} />
                          ))}
                          {stray.map((entry) => <ProcessRow key={entry.id} entry={entry} attributed scannedAt={scannedAt} busy={busy} onStop={(id) => stop.mutate(id)} />)}
                        </List>
                      ) : <EmptyLine>{t('services.launchers.empty')}</EmptyLine>}
                    </Section>
                    {detached.length ? (
                      <Section id="services-detached" title={t('services.detached.title')} count={detached.length} help={t('services.detached.description')}>
                        <List>
                          {detached.map((entry) => <ProcessRow key={entry.id} entry={entry} attributed scannedAt={scannedAt} busy={busy} onStop={(id) => stop.mutate(id)} />)}
                        </List>
                      </Section>
                    ) : null}
                  </>
                ) : null}
          {/* Ce que la page couvre, et pourquoi : replié, c'est une question qu'on se pose
              une fois, pas un texte à relire à chaque visite. */}
          <details className="text-xs leading-relaxed text-ink-faint">
            <summary className="flex w-fit cursor-pointer items-center gap-1.5 hover:text-ink">
              <CircleHelp size={13} aria-hidden />
              {t('services.scopeTitle')}
            </summary>
            <div className="mt-2 flex max-w-2xl flex-col gap-2">
              <p>{t('services.description')}</p>
              <p>{t('services.scope')}</p>
            </div>
          </details>
        </div>
      </div>
    </div>
    {confirming ? (
      <EnvironmentConfirm
        environment={confirming.environment}
        action={confirming.action}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          operate.mutate({ id: confirming.environment.id, action: confirming.action })
          setConfirming(null)
        }}
      />
    ) : null}
    </Cores.Provider>
  )
}

/**
 * Une section : son titre, son compte, et son explication derrière une icône — elle
 * dit ce qu'est une app permanente ou un processus détaché, ce qu'on ne relit pas.
 */
function Section({ id, title, count, help, children }: { id: string; title: string; count: number; help: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 id={id} className="text-sm font-semibold">{title}</h2>
        {count ? <span className="text-xs tabular-nums text-ink-faint">{count}</span> : null}
        <span title={help} className="text-ink-faint"><CircleHelp size={13} aria-label={help} /></span>
      </div>
      {children}
    </section>
  )
}

/** Une liste de lignes séparées, dans un seul cadre : pas une carte par service. */
function List({ children }: { children: ReactNode }) {
  return <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface">{children}</ul>
}

/** « Depuis 4 min », avec l'instant exact en infobulle. */
function Since({ at, scannedAt }: { at: number; scannedAt: number }) {
  const t = useTranslate()
  return <span title={formatTimestamp(at)}>{t('services.since', { duration: formatAge(at, scannedAt) })}</span>
}

/**
 * La commande telle qu'elle se lit d'un coup d'œil : un chemin absolu ne garde que son
 * dernier segment. La ligne entière reste dans les détails, et en infobulle.
 */
function shortCommand(command: string): string {
  return command.replace(/(?:^|(?<=\s))\/(?:[^\s/]+\/)+([^\s/]+)/g, '$1')
}

/** Projet, puis conversation ou terminal d'origine, en une ligne. */
function Attribution({ entry }: { entry: Attributed }) {
  const t = useTranslate()
  return (
    <span className="flex min-w-0 items-center gap-x-1.5">
      {entry.projectId ? <Link to={projectPageHref(entry.projectId)} className="shrink-0 font-medium text-ink-soft hover:text-accent">{entry.projectName}</Link>
        : <span className="shrink-0">{t(entry.conversationId ? 'services.noProject' : 'services.unknownOrigin')}</span>}
      {entry.conversationId ? (
        <>
          <span aria-hidden>·</span>
          <Link to={conversationPath({ id: entry.conversationId, projectId: entry.projectId })} className="flex min-w-0 items-center gap-1 text-accent hover:underline">
            <span className="truncate">{entry.conversationTitle || t('services.conversation')}</span><ArrowUpRight size={12} className="shrink-0" />
          </Link>
        </>
      ) : !entry.projectId ? null : (
        <>
          <span aria-hidden>·</span>
          <span className="truncate">{t(entry.origin === 'terminal' ? 'services.terminal' : entry.origin === 'agent' ? 'services.deletedConversation' : 'services.unknownOrigin')}</span>
        </>
      )}
    </span>
  )
}

/**
 * Une ligne de service : état, nom court et ports, puis une ligne de contexte ; les
 * actions à droite, et tout ce qui est technique — PID, dossier, ligne de commande
 * entière, journal — replié sous « Détails ».
 */
function Row({ dot, icon, name, fullName, ports, linkPorts = true, badges, meta, actions, details, indent = false }: {
  dot?: string
  icon?: ReactNode
  name: ReactNode
  fullName: string
  ports: number[]
  /**
   * Les ports en liens vers `localhost` : vrai pour ce qui écoute sur l'hôte. Ceux d'un
   * environnement (conteneur non relayé, pod) n'y sont pas joignables : pastilles inertes.
   */
  linkPorts?: boolean
  /** D'autres pastilles de port : celles qu'un dev container sert sur l'hôte. */
  badges?: ReactNode
  meta: ReactNode[]
  actions: ReactNode
  details: [MessageKey, ReactNode][]
  indent?: boolean
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  return (
    <li className={cx('flex min-w-0 flex-col', indent && 'pl-3 sm:pl-6')}>
      <div className="flex min-w-0 items-center gap-3 px-3 py-2.5">
        {icon ?? <span aria-hidden className={cx('size-2 shrink-0 rounded-full', dot ?? 'bg-ink-faint')} />}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <code className="min-w-0 truncate font-mono text-sm text-ink" title={fullName}>{name}</code>
            {ports.length || badges ? (
              <span className="flex shrink-0 gap-1" aria-label={t('services.ports')}>
                {badges}
                {ports.map((port) => (
                  <Badge key={port} tone="accent">
                    {linkPorts ? <PortLink port={port} className="inline-flex items-center gap-0.5 hover:underline" /> : `:${port}`}
                  </Badge>
                ))}
              </span>
            ) : null}
          </div>
          {/* Passe à la ligne plutôt que de se chevaucher au téléphone. */}
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-faint">
            {meta.filter(Boolean).map((item, index) => (
              <span key={index} className="flex min-w-0 max-w-full items-center gap-2">
                {index > 0 ? <span aria-hidden>·</span> : null}
                {item}
              </span>
            ))}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {actions}
          <IconButton label={t('services.details')} aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronDown size={15} className={cx('transition-transform', open && 'rotate-180')} />
          </IconButton>
        </div>
      </div>
      {open ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 border-t border-line bg-sunken px-3 py-2.5 text-xs">
          {details.filter(([, value]) => value !== null && value !== undefined && value !== '').map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-ink-faint">{t(label)}</dt>
              <dd className="min-w-0 break-all font-mono text-ink-soft">{value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </li>
  )
}

/** Le libellé d'une action, que le téléphone réduit à son icône : la ligne garde sa place. */
function Label({ children }: { children: ReactNode }) {
  return <span className="hidden sm:inline">{children}</span>
}

/** Un agent ou un terminal, en en-tête de groupe, avec ce qu'il a lancé dessous. */
function LauncherGroup({ launcher, entries, scannedAt, busy, onStop }: {
  launcher: ServiceDto
  entries: ServiceDto[]
  scannedAt: number
  busy: boolean
  onStop: (id: string) => void
}) {
  const t = useTranslate()
  const commands = entries.filter((entry) => entry.kind === 'command')
  const helpers = entries.filter((entry) => entry.kind === 'helper')
  const agent = launcher.origin === 'agent'
  const Icon = agent ? Bot : SquareTerminal
  const memory = launcher.memoryBytes + helpers.reduce((sum, helper) => sum + helper.memoryBytes, 0)
  const helperNames = helpers.map((helper) => helper.command ?? helper.name).join('\n')
  const kind = t(agent ? 'services.launcher.agent' : launcher.origin === 'terminal' ? 'services.launcher.terminal' : 'services.unknownOrigin')
  return (
    <li>
      <section aria-label={`${kind} ${launcher.conversationTitle ?? launcher.projectName ?? launcher.name}`}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 bg-sunken px-3 py-2 text-xs text-ink-faint">
          <Icon size={14} className="shrink-0" />
          <span className="shrink-0 font-medium text-ink-soft">{kind}</span>
          <span aria-hidden>·</span>
          <Attribution entry={launcher} />
          <span className="ml-auto flex shrink-0 items-center gap-2">
            <Since at={launcher.startedAt} scannedAt={scannedAt} />
            <span aria-hidden>·</span>
            <span title={helpers.length ? t('services.launcher.helpersHint', { names: helperNames }) : undefined}>{formatBytes(memory)}</span>
          </span>
        </div>
        {commands.length ? (
          <ul className="divide-y divide-line">
            {commands.map((entry) => (
              <ProcessRow key={entry.id} entry={entry} scannedAt={scannedAt} busy={busy} onStop={onStop} indent
                attributed={entry.conversationId !== launcher.conversationId || entry.projectId !== launcher.projectId} />
            ))}
          </ul>
        ) : <EmptyLine className="px-3 py-2.5 pl-9">{t('services.launcher.idle')}</EmptyLine>}
      </section>
    </li>
  )
}

/** Une commande et tout ce qui en descend, ou un processus détaché. */
function ProcessRow({ entry, attributed, scannedAt, busy, onStop, indent = false }: {
  entry: ServiceDto
  attributed?: boolean
  scannedAt: number
  busy: boolean
  onStop: (id: string) => void
  indent?: boolean
}) {
  const t = useTranslate()
  const cores = useContext(Cores)
  const title = entry.command ?? entry.name
  const names = entry.processes.map((process) => process.count > 1 ? `${process.name} ×${process.count}` : process.name).join(', ')
  return (
    <Row
      indent={indent}
      dot="bg-positive"
      icon={entry.kind === 'detached' ? <Unplug size={14} className="shrink-0 text-ink-faint" aria-hidden /> : undefined}
      name={shortCommand(title)}
      fullName={title}
      ports={entry.ports}
      meta={[
        attributed ? <Attribution entry={entry} /> : null,
        <Since at={entry.startedAt} scannedAt={scannedAt} />,
        cpuText(entry.cpu, cores),
        formatBytes(entry.memoryBytes),
        entry.kind === 'detached' ? t(entry.stopsWithSolera ? 'services.stopsWithSolera' : 'services.shutdownUnknown') : null,
      ]}
      actions={entry.canStop ? (
        <Button variant="ghost" size="sm" icon={<Square size={13} />} title={t('services.stopHint')} aria-label={t('services.stop')} disabled={busy} onClick={() => onStop(entry.id)}>
          <Label>{t('services.stop')}</Label>
        </Button>
      ) : <span className="text-xs text-ink-faint" title={t('services.readOnlyHint')}>{t('services.readOnly')}</span>}
      details={[
        ['services.detail.command', title],
        ['services.detail.cwd', entry.cwd],
        ['services.detail.pid', String(entry.pid)],
        ['services.detail.tree', entry.processCount > 1 ? t('services.tree', { count: entry.processCount, names }) : null],
      ]}
    />
  )
}

function appName(unit: string): string {
  return unit.replace(/^solera-app-/, '').replace(/\.service$/, '')
}

/** Les cœurs de la machine, pour rapporter la charge d'une ligne à la jauge du haut. */
const Cores = createContext(1)

/**
 * La charge d'une ligne, rapportée à toute la machine comme la jauge du haut : « 180 % »
 * d'un cœur ne se compare à rien, « 23 % » des huit se lit à côté des 46 % du total.
 * Sous 1 %, elle se tait.
 */
function cpuText(cpu: number | null, cores: number): string | null {
  const share = cpu === null ? 0 : cpu / cores
  return share >= 0.01 ? `CPU ${Math.round(share * 100)} %` : null
}

/** Pastille et libellé de l'état systemd ; un état inconnu se montre tel quel. */
const APP_STATES: Record<string, { key: MessageKey; dot: string }> = {
  active: { key: 'services.app.state.active', dot: 'bg-positive' },
  activating: { key: 'services.app.state.activating', dot: 'bg-caution' },
  deactivating: { key: 'services.app.state.deactivating', dot: 'bg-caution' },
  reloading: { key: 'services.app.state.reloading', dot: 'bg-caution' },
  failed: { key: 'services.app.state.failed', dot: 'bg-critical' },
  inactive: { key: 'services.app.state.inactive', dot: 'bg-ink-faint' },
}

function AppRow({ app, scannedAt, busy, onAction }: {
  app: ServiceAppDto
  scannedAt: number
  busy: boolean
  onAction: (action: ServiceAppAction) => void
}) {
  const t = useTranslate()
  const cores = useContext(Cores)
  const state = APP_STATES[app.state]
  const name = appName(app.unit)
  const manageable = app.canStop || app.canRestart || app.canReset
  return (
    <Row
      dot={state?.dot}
      name={<span className="font-sans font-medium">{name}</span>}
      fullName={app.unit}
      ports={app.ports}
      meta={[
        <span className={cx(app.state === 'failed' && 'text-critical')}>{state ? t(state.key, { result: app.result }) : app.state}</span>,
        <Attribution entry={app} />,
        app.startedAt !== null ? <Since at={app.startedAt} scannedAt={scannedAt} /> : null,
        cpuText(app.cpu, cores),
        app.memoryBytes !== null ? formatBytes(app.memoryBytes) : null,
        app.enabled ? <span title={t('services.app.enabledHint', { unit: app.unit })}>{t('services.app.enabled')}</span> : null,
      ]}
      actions={
        <>
          {app.canReset ? <Button variant="ghost" size="sm" icon={<X size={13} />} title={t('services.app.resetHint')} aria-label={t('services.app.reset')} disabled={busy} onClick={() => onAction('reset')}><Label>{t('services.app.reset')}</Label></Button> : null}
          {app.canRestart ? (
            <Button variant="ghost" size="sm" icon={app.state === 'inactive' ? <Play size={13} /> : <RotateCw size={13} />} aria-label={t(app.state === 'inactive' ? 'services.app.start' : 'services.app.restart')} disabled={busy} onClick={() => onAction('restart')}>
              <Label>{t(app.state === 'inactive' ? 'services.app.start' : 'services.app.restart')}</Label>
            </Button>
          ) : null}
          {app.canStop ? <Button variant="ghost" size="sm" icon={<Square size={13} />} aria-label={t('services.app.stop')} disabled={busy} onClick={() => onAction('stop')}><Label>{t('services.app.stop')}</Label></Button> : null}
          {!manageable ? <span className="text-xs text-ink-faint" title={t('services.app.readOnlyHint')}>{t('services.readOnly')}</span> : null}
        </>
      }
      details={[
        ['services.detail.command', app.command],
        ['services.detail.description', app.description],
        ['services.detail.cwd', app.cwd],
        ['services.detail.lifetime', !app.enabled && app.transient ? t('services.app.transient') : null],
        ['services.detail.logs', `journalctl --user -u ${app.unit}`],
      ]}
    />
  )
}

/** Un environnement range son projet comme une app : sans projet, sous sa session. */
function environmentAttribution(environment: ServiceEnvironmentDto): Attributed {
  // Le pod partagé fait tourner les sessions de tous : il ne se range sous aucune.
  const session = environment.projectId || environment.sharedPod ? null : environment.sessions[0] ?? null
  return {
    sharedPod: environment.sharedPod,
    projectId: environment.projectId,
    projectName: environment.projectName,
    conversationId: session?.conversationId ?? null,
    conversationTitle: session?.title ?? null,
    origin: session ? 'agent' : 'unknown',
  }
}

function environmentAnchor(id: string): string {
  return `environment-${id.replace(/[^a-zA-Z0-9_-]/g, '-')}`
}

const ENVIRONMENT_STATES: Record<ServiceEnvironmentDto['state'], { key: MessageKey; dot: string }> = {
  starting: { key: 'services.environment.state.starting', dot: 'bg-caution' },
  running: { key: 'services.environment.state.running', dot: 'bg-positive' },
  stopped: { key: 'services.environment.state.stopped', dot: 'bg-ink-faint' },
  failed: { key: 'services.environment.state.failed', dot: 'bg-critical' },
}

/**
 * Un environnement d'exécution, en tête de ce qui y tourne : son état, sa consommation,
 * ses actions ; puis ses sessions et ses terminaux, chacun avec ce qu'il a lancé.
 */
function EnvironmentGroup({ environment, launchers, byLauncher, highlighted, scannedAt, busy, onAction, onStop }: {
  environment: ServiceEnvironmentDto
  /** Les lanceurs de ses sessions et terminaux, sortis de « Agents et terminaux ». */
  launchers: ServiceDto[]
  byLauncher: Map<number, ServiceDto[]>
  highlighted: boolean
  scannedAt: number
  busy: boolean
  onAction: (action: ServiceEnvironmentAction) => void
  onStop: (id: string) => void
}) {
  const t = useTranslate()
  const cores = useContext(Cores)
  const [log, setLog] = useState(false)
  const state = ENVIRONMENT_STATES[environment.state]
  const devcontainer = environment.kind === 'devcontainer'
  const kind = t(devcontainer ? 'services.environment.kind.devcontainer' : 'services.environment.kind.sandbox')
  const shown = new Set(launchers.map((launcher) => launcher.pid))
  // Une session sans lanceur visible (le CLI d'un autre utilisateur) garde sa ligne, sans détail.
  const sessionsAlone = environment.sessions.filter((session) =>
    !launchers.some((launcher) => launcher.origin === 'agent' && launcher.conversationId === session.conversationId))
  const terminalsAlone = environment.terminals.filter((terminal) => terminal.pid === null || !shown.has(terminal.pid))
  const action = (key: ServiceEnvironmentAction, icon: ReactNode, label: MessageKey, title?: string) => (
    <Button variant="ghost" size="sm" icon={icon} title={title} aria-label={t(label)} disabled={busy} onClick={() => onAction(key)}>
      <Label>{t(label)}</Label>
    </Button>
  )
  return (
    <li id={environmentAnchor(environment.id)} className={cx(highlighted && 'ring-2 ring-accent ring-inset')}>
      <section aria-label={`${kind} ${environment.name ?? environment.projectName ?? ''}`}>
        <ul>
          <Row
            linkPorts={false}
            dot={state.dot}
            icon={<span className="relative flex shrink-0 text-ink-faint"><EnvironmentIcon environment={devcontainer ? DEVCONTAINER_ENVIRONMENT : MACHINE_WORKSPACE_ENVIRONMENT} size={14} /><span aria-hidden className={cx('absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full', state.dot)} /></span>}
            name={<span className="font-sans font-medium">{kind}{environment.name ? <span className="font-mono font-normal text-ink-soft"> · {environment.name}</span> : null}</span>}
            fullName={environment.name ?? kind}
            ports={environment.ports.filter((port) =>
              !environment.forwardedPorts.some((forwarded) => forwarded.host === null && forwarded.containerPort === port))}
            badges={environment.forwardedPorts.map((forwarded) => <ForwardedPort key={`${forwarded.host ?? ''}:${forwarded.containerPort}`} port={forwarded} />)}
            meta={[
              environment.idleStoppedAt !== null && environment.state === 'stopped'
                ? <span title={t('services.environment.idleStoppedHint')}>{t('services.environment.idleStopped', { duration: formatAge(environment.idleStoppedAt, scannedAt) })}</span>
                : <span className={cx(environment.state === 'failed' && 'text-critical')} title={environment.error ?? undefined}>{t(state.key)}</span>,
              environment.idleStopsAt !== null
                ? <span title={t('services.environment.idleStopsHint')}>{t('services.environment.idleStops', { when: formatIn(environment.idleStopsAt - scannedAt) })}</span>
                : null,
              environment.projectId
                ? <Link to={projectPageHref(environment.projectId)} className="font-medium text-ink-soft hover:text-accent">{environment.projectName}</Link>
                : environment.sharedPod ? <span className="font-medium text-ink-soft">{t('services.sharedPod')}</span> : null,
              environment.startedAt !== null && environment.state === 'running'
                ? <Since at={environment.startedAt} scannedAt={scannedAt} /> : null,
              cpuText(environment.cpu, cores),
              environmentMemory(environment, t),
              environment.diskBytes !== null ? t('services.environment.disk', { size: formatBytes(environment.diskBytes) }) : null,
              environment.vscodeAttached ? t('services.environment.vscode') : null,
            ]}
            actions={
              <>
                {environment.hasLog ? (
                  <Button variant="ghost" size="sm" icon={<FileText size={13} />} aria-label={t('services.environment.log')} aria-expanded={log} onClick={() => setLog(!log)}>
                    <Label>{t('services.environment.log')}</Label>
                  </Button>
                ) : null}
                {environment.canRebuild ? action('rebuild', <Hammer size={13} />, 'services.environment.rebuild', t('services.environment.rebuildHint')) : null}
                {environment.canResetData
                  ? action('reset-data', <Eraser size={13} />, 'services.environment.resetData', t('services.environment.resetDataHint'))
                  : null}
                {environment.canRestart
                  ? action('restart', environment.state === 'running' ? <RotateCw size={13} /> : <Play size={13} />,
                    environment.state === 'stopped' ? 'services.environment.start' : 'services.environment.restart')
                  : null}
                {environment.canStop
                  ? action('stop', <Square size={13} />, 'services.environment.stop', devcontainer ? undefined : t('services.environment.sandboxStopHint'))
                  : null}
              </>
            }
            details={[
              ['services.environment.detail.error', environment.error],
              ['services.environment.detail.engine', environment.engine],
              ['services.environment.detail.container', environment.name],
              ['services.environment.detail.companions', environment.companions.join(', ')],
              ['services.environment.detail.memoryLimit', environment.memoryLimitBytes !== null ? formatBytes(environment.memoryLimitBytes) : null],
              ['services.environment.detail.disk', environment.diskBytes !== null ? formatBytes(environment.diskBytes) : null],
              ['services.environment.detail.image', environment.imageBytes !== null ? formatBytes(environment.imageBytes) : null],
            ]}
          />
        </ul>
        {log ? <EnvironmentLog id={environment.id} live={environment.state === 'starting'} /> : null}
        {launchers.length || sessionsAlone.length || terminalsAlone.length ? (
          <ul className="divide-y divide-line border-t border-line pl-3 sm:pl-6">
            {launchers.map((launcher) => (
              <LauncherGroup key={launcher.id} launcher={launcher} entries={byLauncher.get(launcher.pid) ?? []}
                scannedAt={scannedAt} busy={busy} onStop={onStop} />
            ))}
            {sessionsAlone.map((session) => (
              <li key={session.conversationId} className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-ink-faint">
                <Bot size={14} className="shrink-0" />
                <span className="shrink-0 font-medium text-ink-soft">{t('services.environment.session')}</span>
                <span aria-hidden>·</span>
                <Link to={conversationPath({ id: session.conversationId, projectId: environment.projectId })} className="flex min-w-0 items-center gap-1 text-accent hover:underline">
                  <span className="truncate">{session.title || t('services.conversation')}</span><ArrowUpRight size={12} className="shrink-0" />
                </Link>
              </li>
            ))}
            {terminalsAlone.map((terminal) => (
              <li key={terminal.id} className="flex min-w-0 items-center gap-2 px-3 py-2 text-xs text-ink-faint">
                <SquareTerminal size={14} className="shrink-0" />
                <span className="shrink-0 font-medium text-ink-soft">{t('services.launcher.terminal')}</span>
                <span aria-hidden>·</span>
                <span className="truncate">{terminal.title}</span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="border-t border-line">
            <EmptyLine className="px-3 py-2.5 pl-9">{t('services.environment.unused')}</EmptyLine>
          </div>
        )}
      </section>
    </li>
  )
}

/**
 * Sa mémoire, rapportée à sa limite quand il en a une (le conteneur `dev` d'un pod,
 * #310) : en couleur d'alerte près de la limite, où une session de plus sera refusée
 * et où le prochain pic fera tomber ses sessions.
 */
function environmentMemory(environment: ServiceEnvironmentDto, t: ReturnType<typeof useTranslate>): ReactNode {
  const used = environment.memoryBytes
  const limit = environment.memoryLimitBytes
  if (used === null) return null
  if (limit === null) return formatBytes(used)
  const near = nearMemoryLimit(used, limit)
  return (
    <span className={cx('tabular-nums', near && 'font-medium text-critical')} title={near ? t('services.environment.memoryNearHint') : undefined}>
      {t('services.environment.memoryOfLimit', { used: formatBytes(used), limit: formatBytes(limit) })}
      {near ? ` · ${t('services.environment.memoryNear')}` : null}
    </span>
  )
}

/**
 * Un port du dev container servi sur l'hôte (#141) : son numéro, et l'adresse de l'hôte
 * quand elle diffère ; en rouge, avec la raison, s'il n'a pas pu l'être.
 */
function ForwardedPort({ port }: { port: ForwardedPortDto }) {
  const t = useTranslate()
  const name = `${port.host ?? ''}:${port.containerPort}`
  if (port.error) {
    return (
      <Badge tone="critical">
        <span title={t(`web.port.error.${port.error.code}`, { port: port.containerPort, detail: port.error.detail })}>{name}</span>
      </Badge>
    )
  }
  if (port.url) {
    // Publié sur le tailnet (#309) : le lien s'ouvre tel quel, du PC comme du téléphone.
    const host = new URL(port.url).hostname
    return (
      <Badge tone="accent">
        <a href={port.url} target="_blank" rel="noreferrer" title={port.label ?? port.url} className="inline-flex items-center gap-0.5 hover:underline">
          {`${name} → ${host}`}<ArrowUpRight size={11} aria-hidden />
        </a>
      </Badge>
    )
  }
  if (port.hostPort === null) return <Badge>{name}</Badge>
  return (
    <Badge tone="accent">
      <PortLink
        port={port.hostPort}
        href={`${port.protocol}://localhost:${port.hostPort}`}
        label={<span title={port.label ?? undefined}>{port.remapped || port.host ? `${name} → localhost:${port.hostPort}` : name}</span>}
        className="inline-flex items-center gap-0.5 hover:underline"
      />
    </Badge>
  )
}

/** Le journal d'un dev container : son dernier démarrage par Solera, puis sa sortie. Suivi en direct pendant un démarrage. */
function EnvironmentLog({ id, live }: { id: string; live: boolean }) {
  const t = useTranslate()
  const query = useEnvironmentLog(id, live)
  const parts: [MessageKey, string][] = query.data
    ? [
        ['services.environment.log.startup', query.data.startup.join('\n')],
        ['services.environment.log.output', query.data.output],
      ]
    : []
  const filled = parts.filter(([, text]) => text.trim())
  return (
    <div className="flex flex-col gap-2 border-t border-line bg-sunken px-3 py-2.5 text-xs">
      {query.error ? <span className="text-critical">{query.error.message}</span>
        : query.isPending ? <InlineLoading>{t('services.environment.log.loading')}</InlineLoading>
          : filled.length === 0 ? <EmptyLine>{t('services.environment.log.empty')}</EmptyLine>
            : filled.map(([label, text]) => (
              <div key={label} className="flex min-w-0 flex-col gap-1">
                <span className="text-ink-faint">{t(label)}</span>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all font-mono text-ink-soft">{text}</pre>
              </div>
            ))}
    </div>
  )
}

/**
 * Avant d'arrêter, de redémarrer ou de reconstruire un environnement dont quelqu'un se
 * sert : qui, et ce qui leur arrivera.
 */
function EnvironmentConfirm({ environment, action, onCancel, onConfirm }: {
  environment: ServiceEnvironmentDto
  action: ServiceEnvironmentAction
  onCancel: () => void
  onConfirm: () => void
}) {
  const t = useTranslate()
  const title: MessageKey = environment.kind === 'sandbox' ? 'services.environment.confirm.sandbox'
    : action === 'stop' ? 'services.environment.confirm.stop'
      : action === 'restart' ? 'services.environment.confirm.restart'
        : action === 'reset-data' ? 'services.environment.confirm.resetData' : 'services.environment.confirm.rebuild'
  const label: MessageKey = action === 'stop' ? 'services.environment.stop'
    : action === 'restart' ? 'services.environment.restart'
      : action === 'reset-data' ? 'services.environment.resetData' : 'services.environment.rebuild'
  const users = [
    ...environment.sessions.map((session) => t('services.environment.confirm.sessionUser', { title: session.title || t('services.environment.session') })),
    ...environment.terminals.map((terminal) => t('services.environment.confirm.terminalUser', { title: terminal.title })),
    ...(environment.vscodeAttached ? [t('services.environment.confirm.vscodeUser')] : []),
  ]
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open) onCancel() }}
      title={t(title)}
      confirmLabel={t(label)}
      tone="critical"
      onConfirm={onConfirm}
    >
      {action === 'rebuild' ? <p>{t('services.environment.confirm.rebuildLoss')}</p> : null}
      {action === 'reset-data' ? <p>{t('services.environment.confirm.resetDataLoss')}</p> : null}
      {users.length ? (
        <>
          <p>{t('services.environment.confirm.users')}</p>
          <ul className="list-disc pl-5">
            {users.map((user, index) => <li key={index}>{user}</li>)}
          </ul>
          <p>{t('services.environment.confirm.resume')}</p>
        </>
      ) : null}
    </ConfirmDialog>
  )
}
