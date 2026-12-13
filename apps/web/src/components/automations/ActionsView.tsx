import { CalendarDays, LayoutGrid, List } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router-dom'
import type { ProjectDto } from '@solera/protocol'
import { Banner } from '@solera/ui'
import { ActionDrawer } from './ActionDrawer'
import { ActionRow, ActionSection } from './ActionRow'
import { ActionTile } from './ActionTile'
import { ActionsAgenda } from './ActionsAgenda'
import { ActionsStatusMeta } from './ActionsStatusMeta'
import { LauncherGroup } from './LauncherGroup'
import { LauncherView } from './LauncherView'
import { NewActionMenu } from './NewActionMenu'
import { SessionWorksSection } from './session-works/SessionWorksSection'
import { useActionGestures, type ActionHandlers } from './useActionGestures'
import { ProjectGroupHeader } from '../places/ProjectPip'
import { ScopeMark, ScopePip } from '../planned/ScopeMarks'
import { PanelHost } from '../shell/PanelHost'
import { FilterChip, OneLineToolbar, ToolbarSearch } from '../toolbar/OneLineToolbar'
import { DisplayMenu, FilterMenu, MenuCheck, MenuHeading, MenuSegment, type ViewOption } from '../toolbar/ToolbarMenus'
import { useLatestParams, useParamWriter } from '../../lib/address'
import type { AgendaScope } from '../../lib/agenda-layout'
import { newActionPanel, withTarget, type ActionPanel } from '../../lib/action-panel'
import {
  ACTIONS_VIEWS,
  ACTION_PARAM,
  WHAT_FILTERS,
  WHAT_LABEL,
  WHEN_FILTERS,
  WHEN_LABEL,
  actionsStatus,
  filterTally,
  inScopes,
  panelAddress,
  panelFromAddress,
  scopedActions,
  sectionsOf,
  toggleFilter,
  withAddress,
  worksShown,
  type ActionsView as View,
  type PanelAddress,
} from '../../lib/actions-tab'
import {
  NO_FILTERS,
  duplicateDraft,
  filterCount,
  matchesFilters,
  matchesQuery,
  scheduleTargetOf,
  type Automation,
  type AutomationFilters,
  type AutomationScope,
  type Section,
  type StateFilter,
} from '../../lib/automations'
import { useAutomations } from '../../lib/automations-query'
import type { EditorSeed } from '../../lib/action-editor'
import { NEW_PARAM } from '../../lib/place'
import {
  defaultTarget,
  launchWhere,
  matchesPlannedQuery,
  scopeKey,
  scopeLabel,
  scopeOfTarget,
  scopeOptions,
  targetOf,
  type PlannedItem,
  type ScopeOption,
} from '../../lib/planned'
import { useProjects } from '../../lib/projects'
import type { ScheduleTarget } from '../../lib/schedules'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import { humanLabel, type SessionWork } from '../../lib/session-works'
import { useAllSessionWorks, useSessionWorks } from '../../lib/session-works-query'
import { useView } from '../../lib/use-view'
import { useVaultState } from '../../lib/vault'

const STATE: StateFilter[] = ['live', 'review', 'failing']

const STATE_LABEL: Record<StateFilter, MessageKey> = {
  live: 'actionsTab.filter.state.live',
  review: 'actionsTab.filter.state.review',
  failing: 'actionsTab.filter.state.failing',
}

const SECTION_TEXT: Record<Section, { title: MessageKey; hint: MessageKey }> = {
  live: { title: 'actionsTab.section.live', hint: 'actionsTab.section.liveHint' },
  review: { title: 'actionsTab.section.review', hint: 'actionsTab.section.reviewHint' },
  scheduled: { title: 'actionsTab.section.scheduled', hint: 'actionsTab.section.scheduledHint' },
  demand: { title: 'actionsTab.section.demand', hint: 'actionsTab.section.demandHint' },
}

const NO_WORKS: SessionWork[] = []

/** Une action des Actions de tous les projets, qui porte sa portée. */
const isScoped = (item: Automation): item is PlannedItem => 'scope' in item

/**
 * Les **Actions** (`actions.md` §1.B, AC-19), d'un projet ou de tous (#460) : les actions
 * et les tâches planifiées, un seul objet (Quoi × Quand). Une barre sur une ligne, puis le
 * **Lanceur** (des tuiles rangées par nature), la **Liste** (par état) ou l'**Agenda** (les
 * passages). Une action s'ouvre dans le tiroir unifié ; `?action=` et `?nouvelle=`
 * l'ouvrent depuis un lien, et le suivent.
 *
 * Pour tous les projets (l'onglet Actions de la Bibliothèque) : les actions des projets
 * ouverts et les tâches hors projet, qui n'apparaissent qu'ici. Chaque ligne nomme son
 * projet, « Filtrer ▾ » ajoute le projet, le Lanceur range ses tuiles par projet (vide, il
 * le dit comme la Liste), et une création propose le projet filtré, sinon le premier.
 */
export function ActionsView({ scope }: { scope: AutomationScope }) {
  const projectId = 'all' in scope ? null : scope.projectId
  return <Actions key={projectId ?? 'all'} projectId={projectId} />
}

function Actions({ projectId }: { projectId: string | null }) {
  const t = useTranslate()
  const all = projectId === null
  const data = useAutomations(projectId ? { projectId } : { all: true })
  const { data: allProjects } = useProjects()
  const { data: vault } = useVaultState()
  const projects = useMemo(() => (all ? (allProjects ?? []).filter((project) => !project.archivedAt) : []), [all, allProjects])
  const projectIds = useMemo(() => projects.map((project) => project.id), [projects])
  const projectWorks = useSessionWorks(projectId ?? undefined)
  const everyWorks = useAllSessionWorks(projectIds)
  const works = useMemo(() => (all ? [...everyWorks.values()].flat() : projectWorks), [all, everyWorks, projectWorks])
  // Le projet de chaque processus : les Actions de tous les projets en mêlent plusieurs dans la Liste.
  const projectOfWork = useMemo(() => {
    const byWork = new Map<SessionWork, string>()
    for (const [id, list] of everyWorks) for (const work of list) byWork.set(work, id)
    return (work: SessionWork) => projectId ?? byWork.get(work) ?? ''
  }, [everyWorks, projectId])

  const items: (Automation | PlannedItem)[] = useMemo(() => (all ? scopedActions(data.items, projects) : data.items), [all, data.items, projects])
  const [view, setView] = useView<View>('actions', projectId, ACTIONS_VIEWS)
  const [agendaScope, setAgendaScope] = useState<AgendaScope>('week')
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<AutomationFilters>(NO_FILTERS)
  const [scopes, setScopes] = useState<string[]>([])
  const [panel, setPanel] = usePanelAddress()
  const gestures = useActionGestures(projectId, setPanel)

  const projectOf = (id: string) => projects.find((project) => project.id === id) ?? null
  const scopeOf = (item: Automation) => (isScoped(item) ? item.scope : scopeOfTarget(scheduleTargetOf(item), projectOf))
  const options = useMemo(() => (all ? scopeOptions(items.filter(isScoped), t) : []), [all, items, t])
  /*
    Une création d'ici : dans le projet filtré quand il n'y en a qu'un, sinon le premier.
    L'éditeur fige sa portée au montage : le tiroir attend les projets (`?nouvelle=` à froid).
  */
  const picked = scopes.length === 1 ? options.find((option) => option.key === scopes[0]) : undefined
  const creation: ScheduleTarget = picked ? targetOf(picked.scope) : defaultTarget(projects, { vault: vault?.configured === true })
  const create = (next: ActionPanel, target: ScheduleTarget = creation) => setPanel(all ? withTarget(next, target) : next)

  const shown = useMemo(
    () =>
      items.filter(
        (item) =>
          matchesFilters(item, filters) &&
          (isScoped(item) ? inScopes(scopeKey(item.scope), scopes) && matchesPlannedQuery(item, query, t) : matchesQuery(item, query)),
      ),
    [items, filters, scopes, query, t],
  )
  const labelOf = (work: SessionWork) => humanLabel(work, t)
  const worksHere = worksShown(works, filters, query, labelOf).filter((work) => inScopes(projectOfWork(work), scopes))
  const tally = filterTally(items)
  const status = actionsStatus(items, works)
  const active = filterCount(filters) + scopes.length

  const toggle = <G extends keyof AutomationFilters>(group: G, value: AutomationFilters[G][number]) =>
    setFilters((current) => toggleFilter(current, group, value))
  const toggleScope = (key: string) => setScopes((current) => (current.includes(key) ? current.filter((entry) => entry !== key) : [...current, key]))
  const scopeName = (key: string) => {
    const option = options.find((entry) => entry.key === key)
    return option ? scopeLabel(option.scope, t) : key
  }
  const chips = [
    ...scopes.map((key) => ({ key: `scope-${key}`, label: scopeName(key), clear: () => toggleScope(key) })),
    ...filters.what.map((entry) => ({ key: `what-${entry}`, label: t(WHAT_LABEL[entry]), clear: () => toggle('what', entry) })),
    ...filters.when.map((entry) => ({ key: `when-${entry}`, label: t(WHEN_LABEL[entry]), clear: () => toggle('when', entry) })),
    ...filters.state.map((entry) => ({ key: `state-${entry}`, label: t(STATE_LABEL[entry]), clear: () => toggle('state', entry) })),
  ]

  /*
    Hors d'un projet, un duplicata reste dans le projet de l'action d'où il vient, et les
    gestes qui ouvrent l'éditeur d'une création prennent la portée proposée.
  */
  const handlers: ActionHandlers = all
    ? {
        ...gestures.handlers,
        onDuplicate: (item) => create({ mode: 'edit', seed: { draft: duplicateDraft(item, t) }, back: null }, scheduleTargetOf(item)),
      }
    : gestures.handlers

  const views: ViewOption<View>[] = [
    { key: 'lanceur', label: t('actionsTab.view.lanceur'), icon: <LayoutGrid size={16} /> },
    { key: 'liste', label: t('actionsTab.view.liste'), icon: <List size={16} /> },
    { key: 'agenda', label: t('actionsTab.view.agenda'), icon: <CalendarDays size={16} /> },
  ]

  const filterMenu = (
    <FilterMenu
      active={active}
      onClearAll={() => {
        setFilters(NO_FILTERS)
        setScopes([])
      }}
    >
      {all && options.length > 0 ? (
        <>
          <MenuHeading>{t('actionsTab.filter.project')}</MenuHeading>
          {options.map((option) => (
            <MenuCheck key={option.key} checked={scopes.includes(option.key)} onChange={() => toggleScope(option.key)} aside={option.count}>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ScopeMark scope={option.scope} /> <span className="truncate">{scopeLabel(option.scope, t)}</span>
              </span>
            </MenuCheck>
          ))}
        </>
      ) : null}
      <MenuHeading>{t('actionsTab.filter.what')}</MenuHeading>
      {WHAT_FILTERS.map((entry) => (
        <MenuCheck key={entry} checked={filters.what.includes(entry)} onChange={() => toggle('what', entry)} aside={tally.what[entry]}>
          {t(WHAT_LABEL[entry])}
        </MenuCheck>
      ))}
      <MenuHeading>{t('actionsTab.filter.when')}</MenuHeading>
      {WHEN_FILTERS.map((entry) => (
        <MenuCheck key={entry} checked={filters.when.includes(entry)} onChange={() => toggle('when', entry)} aside={tally.when[entry]}>
          {t(WHEN_LABEL[entry])}
        </MenuCheck>
      ))}
      <MenuHeading>{t('actionsTab.filter.state')}</MenuHeading>
      {STATE.map((entry) => (
        <MenuCheck key={entry} checked={filters.state.includes(entry)} onChange={() => toggle('state', entry)} aside={tally.state[entry]}>
          {t(STATE_LABEL[entry])}
        </MenuCheck>
      ))}
    </FilterMenu>
  )

  const displayMenu = (
    <DisplayMenu views={views} value={view} onChange={setView}>
      {view === 'agenda' ? (
        <>
          <MenuHeading>{t('actionsTab.display.period')}</MenuHeading>
          <MenuSegment<AgendaScope>
            label={t('actionsTab.display.period')}
            segments={[
              { value: 'week', label: t('agenda.scope.week') },
              { value: 'day', label: t('agenda.scope.day') },
            ]}
            value={agendaScope}
            onChange={setAgendaScope}
          />
        </>
      ) : (
        <p className="px-3 pt-1 text-xs text-ink-faint">{t(view === 'lanceur' ? 'actionsTab.display.lanceurHint' : 'actionsTab.display.listeHint')}</p>
      )}
    </DisplayMenu>
  )

  const makeAction = (seed: EditorSeed, work: SessionWork) =>
    create({ mode: 'edit', seed, back: null }, { scope: 'project', projectId: projectOfWork(work) })
  const nothing = !data.isPending && (!all || allProjects !== undefined) && items.length === 0 && works.length === 0
  const noMatch = !nothing && shown.length === 0 && worksHere.length === 0 && (active > 0 || query.trim() !== '')

  const launcher = all ? (
    <AllLaunchers
      projects={projects}
      options={options}
      items={shown.filter(isScoped)}
      worksOf={(id) => (inScopes(id, scopes) ? worksHere.filter((work) => projectOfWork(work) === id) : NO_WORKS)}
      handlers={handlers}
      onPanel={create}
    />
  ) : (
    <>
      <SessionWorksSection projectId={projectId ?? projectOfWork} works={worksHere} variant="tiles" onMakeAction={makeAction} />
      <LauncherView items={shown} handlers={handlers} servedOf={gestures.servedOf} serving={gestures.serving} onNew={(kind) => create(newActionPanel(kind))} />
    </>
  )

  return (
    <div className="relative flex h-full min-h-0 flex-col overflow-clip">
      <OneLineToolbar
        search={<ToolbarSearch value={query} onChange={setQuery} placeholder={t('actionsTab.search')} />}
        filter={filterMenu}
        chips={chips.map((chip) => (
          <FilterChip key={chip.key} onClear={chip.clear}>
            {chip.label}
          </FilterChip>
        ))}
        extra={
          <span className="hidden sm:flex">
            <ActionsStatusMeta
              status={status}
              onRunning={() => setFilters({ ...NO_FILTERS, state: ['live'] })}
              onReview={() => setFilters({ ...NO_FILTERS, state: ['review'] })}
            />
          </span>
        }
        display={displayMenu}
        action={<NewActionMenu onPick={(kind) => create(newActionPanel(kind))} />}
      />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex flex-col gap-7 px-4 pt-4 pb-28 md:px-6 md:pt-6">
          {gestures.error ? <Banner>{gestures.error}</Banner> : null}
          {view === 'lanceur' && !(all && (nothing || noMatch)) ? (
            launcher
          ) : view === 'agenda' ? (
            <ActionsAgenda items={shown} scope={agendaScope} onScope={setAgendaScope} onOpen={(item) => handlers.onOpen(item)} />
          ) : nothing || noMatch ? (
            <p className="rounded-xl border border-dashed border-line px-4 py-8 text-center text-sm text-ink-faint">
              {t(nothing ? 'actionsTab.empty' : 'actionsTab.noMatch')}
            </p>
          ) : (
            <ListView
              items={shown}
              handlers={handlers}
              servedOf={gestures.servedOf}
              place={all ? (item) => <ScopePip scope={scopeOf(item)} plain className="shrink-0" /> : undefined}
              works={
                <SessionWorksSection
                  projectId={projectId ?? projectOfWork}
                  works={worksHere}
                  variant="rows"
                  place={all ? (work) => <ScopePip scope={scopeOfTarget({ scope: 'project', projectId: projectOfWork(work) }, projectOf)} plain /> : undefined}
                  onMakeAction={makeAction}
                />
              }
            />
          )}
        </div>
      </div>

      <ActionDrawer
        projectId={projectId}
        items={items}
        panel={all ? (allProjects ? withTarget(panel, creation) : null) : panel}
        onPanel={setPanel}
        onClose={() => setPanel(null)}
        launchWhere={all ? (item) => launchWhere(scopeOf(item), t) : undefined}
      />
      {gestures.dialogs}
      {projectId ? <PanelHost projectId={projectId} /> : null}
    </div>
  )
}

/**
 * Le Lanceur de tous les projets : celui de chaque projet, dans l'ordre des projets, sous
 * l'en-tête de son groupe et séparé du suivant par un filet, avec ses processus, puis les tâches hors projet par portée (le Savoir, l'instance, sans
 * projet). Un groupe sans rien à montrer se tait.
 */
function AllLaunchers({
  projects,
  options,
  items,
  worksOf,
  handlers,
  onPanel,
}: {
  projects: readonly ProjectDto[]
  options: readonly ScopeOption[]
  items: readonly PlannedItem[]
  worksOf: (projectId: string) => SessionWork[]
  handlers: ActionHandlers
  onPanel: (panel: ActionPanel, target: ScheduleTarget) => void
}) {
  const t = useTranslate()
  const outside = options.filter((option) => option.scope.kind !== 'project')
  return (
    <>
      {projects.map((project) => {
        const mine = items.filter((item) => item.projectId === project.id)
        const works = worksOf(project.id)
        return mine.length === 0 && works.length === 0 ? null : (
          <ProjectLauncher key={project.id} project={project} items={mine} works={works} onPanel={onPanel} />
        )
      })}
      {outside.map((option) => {
        const mine = items.filter((item) => scopeKey(item.scope) === option.key)
        return mine.length === 0 ? null : (
          <LauncherGroup
            key={option.key}
            icon={<ScopeMark scope={option.scope} />}
            title={scopeLabel(option.scope, t)}
            count={mine.length}
            add={{ label: t('actionsTab.group.addAgent'), onClick: () => onPanel(newActionPanel('agent'), targetOf(option.scope)) }}
          >
            {mine.map((item) => (
              <ActionTile key={item.id} item={item} served={null} serving={null} handlers={handlers} />
            ))}
          </LauncherGroup>
        )
      })}
    </>
  )
}

/**
 * Le Lanceur d'un projet parmi tous : les mêmes tuiles et les mêmes gestes que dans son
 * onglet Actions, ce qu'un service sert compris ; le tiroir est celui de la page.
 */
function ProjectLauncher({
  project,
  items,
  works,
  onPanel,
}: {
  project: ProjectDto
  items: Automation[]
  works: SessionWork[]
  onPanel: (panel: ActionPanel, target: ScheduleTarget) => void
}) {
  const t = useTranslate()
  const target: ScheduleTarget = { scope: 'project', projectId: project.id }
  const gestures = useActionGestures(project.id, (panel) => onPanel(panel, target))
  const handlers: ActionHandlers = {
    ...gestures.handlers,
    onDuplicate: (item) => onPanel({ mode: 'edit', seed: { draft: duplicateDraft(item, t) }, back: null }, target),
  }
  return (
    <section data-actions-project={project.id} className="-mx-4 flex flex-col gap-7 border-b border-line px-4 pb-7 md:-mx-6 md:px-6">
      <ProjectGroupHeader project={project} count={items.length} />
      {gestures.error ? <Banner>{gestures.error}</Banner> : null}
      <SessionWorksSection projectId={project.id} works={works} variant="tiles" onMakeAction={(seed) => onPanel({ mode: 'edit', seed, back: null }, target)} />
      <LauncherView
        items={items}
        handlers={handlers}
        servedOf={gestures.servedOf}
        serving={gestures.serving}
        onNew={(kind) => onPanel(newActionPanel(kind), target)}
      />
      {gestures.dialogs}
    </section>
  )
}

/** La Liste (LST-1) : En cours, Lancés par les sessions, À relire, Planifiées, À la demande. */
function ListView({
  items,
  handlers,
  servedOf,
  place,
  works,
}: {
  items: Automation[]
  handlers: ActionHandlers
  servedOf: ReturnType<typeof useActionGestures>['servedOf']
  place?: (item: Automation) => ReactNode
  works: ReactNode
}) {
  const t = useTranslate()
  const sections = sectionsOf(items)
  const section = (key: Section) => (
    <ActionSection
      key={key}
      title={t(SECTION_TEXT[key].title)}
      hint={t(SECTION_TEXT[key].hint)}
      count={sections[key].length}
      tone={key === 'review' ? 'caution' : undefined}
    >
      {sections[key].map((item) => (
        <ActionRow key={item.id} item={item} section={key} served={servedOf(item)} place={place?.(item)} handlers={handlers} />
      ))}
    </ActionSection>
  )
  return (
    <>
      {section('live')}
      {works}
      {section('review')}
      {section('scheduled')}
      {section('demand')}
    </>
  )
}

/**
 * Le tiroir et l'adresse, dans les deux sens (AO-7) : `?action=` et `?nouvelle=`
 * l'ouvrent au chargement ou depuis un lien suivi sur la page ; l'ouvrir, le fermer ou
 * passer du détail à l'édition réécrivent l'adresse, sans entrée d'historique.
 */
function usePanelAddress(): [ActionPanel | null, (next: ActionPanel | null) => void] {
  const [params] = useSearchParams()
  const latest = useLatestParams()
  const write = useParamWriter()
  const action = params.get(ACTION_PARAM)
  const nouvelle = params.get(NEW_PARAM)
  const [panel, setPanelState] = useState<ActionPanel | null>(() => panelFromAddress({ action, nouvelle }))
  // L'adresse que la page a écrite elle-même : une autre vient d'un lien, et se suit.
  const written = useRef(keyOf({ action, nouvelle }))
  useEffect(() => {
    const key = keyOf({ action, nouvelle })
    // Un rendu en retard sur l'adresse montre une adresse déjà dépassée.
    if (key === written.current || key !== keyOf(addressOf(latest()))) return
    written.current = key
    setPanelState(panelFromAddress({ action, nouvelle }))
  }, [action, nouvelle, latest])

  /*
    L'adresse se lit au moment du geste : celle que rend le routeur retarde d'une
    transition sur le tiroir, et la fermeture que garde le tiroir date parfois d'un rendu
    où `?action=` n'était pas encore posé.
  */
  const setPanel = useCallback(
    (next: ActionPanel | null) => {
      setPanelState(next)
      const now = addressOf(latest())
      const target = panelAddress(next, now.nouvelle)
      written.current = keyOf(target)
      if (written.current !== keyOf(now)) write((current) => withAddress(current, target), { replace: true })
    },
    [latest, write],
  )
  return [panel, setPanel]
}

const keyOf = (address: PanelAddress) => `${address.action ?? ''}|${address.nouvelle ?? ''}`

const addressOf = (params: URLSearchParams): PanelAddress => ({ action: params.get(ACTION_PARAM), nouvelle: params.get(NEW_PARAM) })
