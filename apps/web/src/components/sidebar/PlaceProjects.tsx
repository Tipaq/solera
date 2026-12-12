import { ArrangeToggle, ProjectCardTree, useSidebarArrange } from './ProjectCardTree'
import {
  DndContext,
  MouseSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import { restrictToParentElement, restrictToVerticalAxis } from '@dnd-kit/modifiers'
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import {
  ChevronRight,
  ChevronsUpDown,
  Focus,
  FolderPlus,
  ListTree,
  MessagesSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  Settings,
  SquareTerminal,
  Users,
  ChevronDown,
  Zap,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { NavLink, useMatch, useNavigate } from 'react-router-dom'
import type { ConversationDto, ProjectDto } from '@solera/protocol'
import { useOpenConversationId } from '../../lib/conversation-route'
import { currentProjectFocus, setProjectFocus, useProjectFocus, useSessionLimit } from '../../lib/display-settings'
import { newSessionHref } from '../../lib/hrefs'
import { useTranslate } from '../../lib/i18n'
import { NO_PROJECT } from '../../lib/sessions-view'
import { cutToBudget } from '../../lib/sidebar-budget'
import { useUpdateProject } from '../../lib/projects'
import { useLiveConversations } from '../../lib/activity'
import { useHasUnread } from '../../lib/reads'
import { mostUrgent, threadState } from '../../lib/signals'
import { useUpdateCollapsedProjects, useUserSettings } from '../../lib/user-settings'
import { ProjectAvatar } from '../ProjectAvatar'
import { AllSessionsLine } from './AllSessionsLine'
import { ConversationLine } from './ConversationLine'
import { useSessionBudget } from './fit-budget'
import { RenameInput } from './RenameInput'
import { useRowMenu } from './row-menu'
import { SessionStateDot } from '../sessions/SessionState'
import {
  cx,
  EmptyLine,
  IconButton,
  Menu,
  MenuItem,
  MenuSeparator,
  Tooltip,
  TooltipButton,
} from '@solera/ui'

/**
 * Neutralise le clic qui suit immédiatement un glisser-déposer.
 *
 * L'écouteur est posé en phase de capture pour passer avant le lien, et retiré au tour
 * de boucle suivant : si le glissement n'a produit aucun clic, il ne doit surtout pas
 * manger le clic légitime d'après.
 */
function swallowNextClick(): void {
  const swallow = (event: MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
  }
  window.addEventListener('click', swallow, { capture: true, once: true })
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
}

/**
 * Souris : un seuil de déplacement, pour que le clic sur un lien reste un clic.
 * Tactile : un appui long, sinon le glissement volerait le défilement de la liste.
 */
function useDragSensors() {
  return useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 8 } }),
  )
}

/**
 * Le lieu *Projets* : l'arbre des projets.
 *
 * Le projet ouvert au centre est déplié, les autres sont des lignes. Le dépli est un
 * état du compte : **rien ne se déplie ni ne se replie tout seul**, et aucune ligne
 * n'est surlignée quand ce qui est ouvert n'appartient pas à ce lieu. On retrouve la
 * colonne telle qu'on l'a laissée ; c'est la bande du haut qui dit où l'on est.
 *
 * **Ou un seul projet à la fois** (#51), au choix et local au navigateur : l'arbre tient
 * mal à trente projets, le sélecteur coûte trop cher à trois, d'où un réglage et non un
 * remplacement. Le `ProjectSwitcher` d'avant `075ee35` a été retiré pour ses 12 rem de
 * haut, et cette raison tient toujours : le mode projet ne lui ajoute qu'**une ligne**
 * (`FocusedProject`), ⇅ pour changer de projet, le nom, + et ⋯. On y entre depuis la
 * ligne d'un projet de l'arbre ; on en sort par « Tous les projets », en tête de la
 * liste ⇅. Le projet affiché suit la conversation qu'on ouvre.
 */
export function PlaceProjects({ projects, conversations, onNavigate, onReorder }: {
  projects: ProjectDto[]
  conversations: ConversationDto[]
  onNavigate: () => void
  onReorder: (ids: string[]) => void
}) {
  const t = useTranslate()
  const sensors = useDragSensors()
  /** Le projet ouvert au centre, quelle que soit sa page : son groupe suit. */
  const openProjectId = useMatch('/p/:projectId/*')?.params.projectId
  const focus = useProjectFocus()

  /**
   * Le repli vient du compte, pas du navigateur : on referme un projet parce qu'on n'y
   * travaille pas en ce moment, ce qui reste vrai d'un poste à l'autre.
   */
  const { data: settings } = useUserSettings()
  const setCollapsedProjects = useUpdateCollapsedProjects()
  const collapsed = useMemo(
    () => new Set(settings?.collapsedProjects ?? []),
    [settings?.collapsedProjects],
  )
  const toggle = (projectId: string) => {
    const next = new Set(collapsed)
    if (!next.delete(projectId)) next.add(projectId)
    setCollapsedProjects.mutate([...next])
  }

  /**
   * Pendant qu'on déplace un projet, toutes les conversations sont repliées : un projet
   * qui en porte trente rend la liste plus haute que l'écran et le glissement devient
   * impraticable. Temporaire, et sans écraser les replis voulus.
   */
  const [dragging, setDragging] = useState(false)

  const onDragEnd = (event: DragEndEvent) => {
    setDragging(false)
    // Un glissement se termine par un `mouseup` sur le lien du projet : sans avaler le
    // clic qui suit, réordonner ouvrirait le projet déplacé.
    swallowNextClick()
    const { active, over } = event
    if (!over || active.id === over.id) return
    const ids = projects.map((project) => project.id)
    const from = ids.indexOf(String(active.id))
    const to = ids.indexOf(String(over.id))
    if (from === -1 || to === -1) return
    onReorder(arrayMove(ids, from, to))
  }

  const free = useMemo(
    () => conversations.filter((entry) => entry.projectId === null),
    [conversations],
  )

  // Un projet retiré depuis ne s'affiche pas seul : l'arbre reprend, sans effacer le
  // choix — la liste des projets peut simplement ne pas être encore là.
  const focused = focus === null ? null : projects.find((project) => project.id === focus)
  if (focus !== undefined && focused !== undefined) {
    return (
      <>
        <ArrangeToggle />
        <FocusedProject
          project={focused}
          projects={projects}
          conversations={conversations}
          onNavigate={onNavigate}
        />
      </>
    )
  }

  if (projects.length === 0 && free.length === 0) {
    return (
      <div className="px-2 pb-4">
        <EmptyLine className="px-2.5 py-2">{t('shell.projects.empty')}</EmptyLine>
        <NewProjectRow onNavigate={onNavigate} />
      </div>
    )
  }

  return (
    <div className="px-2 pb-4">
      <ArrangeToggle />
      {/* *Sans projet* ouvre la liste, avant les projets : c'est une boîte de réception,
          pas un cas particulier qu'on range en bas. Hors du contexte de glissement — on
          ne réordonne que des projets, et ce groupe n'en est pas un. */}
      {free.length > 0 ? (
        <ul>
          <FreeThreadsGroup conversations={free} onNavigate={onNavigate} />
        </ul>
      ) : null}
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        onDragStart={() => setDragging(true)}
        onDragEnd={onDragEnd}
        onDragCancel={() => {
          setDragging(false)
          swallowNextClick()
        }}
      >
        <SortableContext items={projects.map((project) => project.id)} strategy={verticalListSortingStrategy}>
          <ul>
            {projects.map((project) => (
              <ProjectGroup
                key={project.id}
                project={project}
                conversations={conversations.filter((entry) => entry.projectId === project.id)}
                // Le projet qui porte la conversation ouverte se déplie d'office :
                // la colonne suit ce qu'on lit, et une ligne sélectionnée sous un
                // groupe fermé ne se voit pas.
                open={!dragging && (!collapsed.has(project.id) || project.id === openProjectId)}
                onToggle={() => toggle(project.id)}
                onNavigate={onNavigate}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      <NewProjectRow onNavigate={onNavigate} />
    </div>
  )
}

/**
 * Le groupe *Sans projet*, en tête de la liste.
 *
 * Une conversation neuve n'appartient à rien (carte #14) : ses fils doivent donc avoir
 * un domicile visible, sans quoi ils ne s'atteignent que par la palette. Pas d'avatar,
 * pas de `⋯`, pas de board ni de planification — il n'y a pas de projet derrière, juste
 * des fils.
 *
 * Le repli reste local au navigateur, à la différence de celui d'un projet : le réglage
 * du compte est une liste d'identifiants de projets, validée comme des UUID côté serveur,
 * et ce groupe n'en a pas.
 */
function FreeThreadsGroup({ conversations, onNavigate }: {
  conversations: ConversationDto[]
  onNavigate: () => void
}) {
  const t = useTranslate()
  const [open, setOpen] = useState(true)
  const openConversationId = useOpenConversationId()
  const hasUnread = useHasUnread(conversations, openConversationId)

  return (
    <li>
      <div className="group flex h-11 items-center gap-0.5 rounded-md pr-1 text-ink transition-colors hover:bg-surface-high md:h-9 pointer-coarse:h-11 pointer-coarse:pr-0">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 text-left text-sm font-semibold"
        >
          <MessagesSquare size={16} className="shrink-0 text-ink-faint" />
          <span className="truncate">{t('destination.none')}</span>
          {!open && hasUnread ? (
            <span title={t('shell.project.unread')}><SessionStateDot state="unread" labelled={false} /></span>
          ) : null}
        </button>

        <span className="hidden shrink-0 group-hover:flex group-focus-within:flex pointer-coarse:hidden">
          <IconButton label={t('shell.project.focusFree')} size="sm" onClick={() => setProjectFocus(null)}>
            <Focus size={14} />
          </IconButton>
        </span>

        <Tooltip label={t('shell.conversation.new')}>
          <NavLink
            to="/c/new"
            onClick={onNavigate}
            aria-label={t('shell.conversation.new')}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-surface-high hover:text-ink pointer-coarse:size-11"
          >
            <Plus size={14} />
          </NavLink>
        </Tooltip>

        <TooltipButton
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-label={open ? t('shell.threads.collapseFree') : t('shell.threads.expandFree')}
          aria-expanded={open}
          className="flex size-11 shrink-0 items-center justify-center rounded text-ink-faint hover:text-ink md:size-6 pointer-coarse:size-11"
        >
          <ChevronRight size={14} className={cx('transition-transform', open && 'rotate-90')} />
        </TooltipButton>
      </div>

      {open ? (
        <div className="mb-1 ml-3 border-l border-line pl-1.5">
          {/* Même liste que sous un projet : même budget, même ligne de fin. */}
          <ProjectSessions conversations={conversations} projectId={null} onNavigate={onNavigate} />
        </div>
      ) : null}
    </li>
  )
}

function NewProjectRow({ onNavigate }: { onNavigate: () => void }) {
  const t = useTranslate()
  return (
    <NavLink
      to="/projects/new"
      onClick={onNavigate}
      className="flex h-11 items-center gap-2.5 rounded-md px-2.5 text-sm text-ink-faint transition-colors hover:bg-surface-high hover:text-ink md:h-9 pointer-coarse:h-11"
    >
      <FolderPlus size={16} className="shrink-0" />
      {t('shell.projects.new')}
    </NavLink>
  )
}

function ProjectGroup({
  project,
  conversations,
  open,
  onToggle,
  onNavigate,
}: {
  project: ProjectDto
  /** Actives et rangées mêlées : le groupe fait lui-même la coupure. */
  conversations: ConversationDto[]
  open: boolean
  onToggle: () => void
  onNavigate: () => void
}) {
  const t = useTranslate()
  const updateProject = useUpdateProject()
  const openConversationId = useOpenConversationId()
  /*
    Les deux points d'état de la ligne, selon la charte de `threadState` : celui du
    travail en cours, et celui de ce qui réclame — le plus urgent des fils qui attendent
    ou n'ont pas été lus, de la même couleur que sur leur propre ligne. Le flux vivant et non le statut REST — un agent qui démarre doit
    allumer la ligne sans attendre la prochaine requête.

    Les tirs planifiés comptent ici, à la différence de la liste : une tâche qui a planté
    toute seule réclame bien un regard, et sa ligne est précisément celle qu'on ne voit
    pas puisqu'elle n'est pas listée.
  */
  const live = useLiveConversations(conversations, openConversationId ?? undefined)
  const running = live.some((entry) => entry.running)
  const demanding = mostUrgent(
    live
      .filter((entry) => entry.awaiting || entry.unread)
      .map((entry) => threadState({ status: entry.status, busy: entry.running, unread: entry.unread })),
  )
  const [editing, setEditing] = useState(false)
  const rowMenu = useRowMenu()

  /**
   * Seul l'en-tête sert de poignée : des listeners posés sur l'élément entier
   * engloberaient la liste des sessions, qu'on ne déplace plus mais qui reste
   * cliquable ligne à ligne.
   */
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: project.id, disabled: editing })

  const commitRename = (draft: string) => {
    setEditing(false)
    const name = draft.trim()
    if (name && name !== project.name) updateProject.mutate({ id: project.id, name })
  }

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={cx(isDragging && 'shadow-float z-10 rounded-md bg-surface-high opacity-90')}
    >
      {/* Le fond est porté par la ligne entière, pas par le lien : sinon les boutons
          d'action se retrouvent visuellement hors de l'élément survolé. */}
      <div
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        // Sur l'en-tête seul : les conversations dessous ont le leur.
        onContextMenu={rowMenu.onContextMenu}
        className="group flex h-11 items-center gap-0.5 rounded-md pr-1 text-ink transition-colors hover:bg-surface-high md:h-9 pointer-coarse:h-11 pointer-coarse:pr-0"
      >
        {editing ? (
          <RenameInput
            value={project.name}
            onCommit={commitRename}
            onCancel={() => setEditing(false)}
            className="h-7 min-w-0 flex-1 rounded border border-accent bg-sunken px-1.5 text-sm text-ink outline-none"
          />
        ) : (
          <NavLink
            /* Toujours le tableau de bord : c'est la porte du projet, et une porte
               ne se déplace pas. Le clic rouvrait la dernière vue consultée, si bien
               qu'un passage par le board la rendait définitive — la page qui dit où en
               est le projet devenait alors introuvable sans taper son adresse. Le
               board et une conversation neuve sont à un clic de là, en haut de page. */
            to={`/p/${project.id}`}
            onClick={onNavigate}
            // Renommer au double-clic, comme dans un explorateur de fichiers.
            onDoubleClick={(event) => {
              event.preventDefault()
              if (project.isOwner) setEditing(true)
            }}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-2.5 text-sm font-semibold"
            title={project.name}
          >
            <ProjectAvatar project={project} className="size-4" />
            <span className="truncate">{project.name}</span>
            {project.activeTerminals > 0 ? (
              <SquareTerminal size={11} className="shrink-0 text-positive" aria-label={t('shell.project.terminals')} />
            ) : null}
            {project.visibility === 'shared' ? (
              <Users size={11} className="shrink-0 text-ink-faint" aria-label={t('shell.project.shared')} />
            ) : null}
          </NavLink>
        )}

        {/*
          Au repos les deux points d'état, au survol « N'afficher que ce projet », le `+`
          et le `⋯` : ils **cèdent la place**, on n'ajoute pas. La ligne portait quatre
          cibles et pas une de plus ; le mode projet (#51) lui en donne une cinquième,
          au survol seulement. Au doigt, où il n'y a pas de survol, le `+` et le `⋯`
          sont permanents, et l'entrée dans le projet est la tête du `⋯`.

          Les points disent ce que les sessions réclament, sans aller chercher les
          cartes : la colonne tient déjà toutes les conversations, elle n'a pas de
          requête à faire pour ces deux pastilles.
        */}
        <span
          aria-hidden
          data-project-state
          className="flex shrink-0 items-center gap-1 pr-1 group-hover:hidden group-focus-within:hidden group-has-[[data-state=open]]:hidden pointer-coarse:hidden"
        >
          {running ? <SessionStateDot state="working" labelled={false} /> : null}
          {demanding ? <SessionStateDot state={demanding} labelled={false} /> : null}
        </span>

        {/* Visibles tant que le menu est ouvert : le focus est parti dans le menu, et
            sans son déclencheur à l'écran il s'ancrerait dans le coin de la fenêtre. */}
        <span className="hidden shrink-0 items-center group-hover:flex group-focus-within:flex has-[[data-state=open]]:flex pointer-coarse:flex">
          <span className="contents pointer-coarse:hidden">
            <IconButton label={t('shell.project.focus', { name: project.name })} size="sm" onClick={() => setProjectFocus(project.id)}>
              <Focus size={14} />
            </IconButton>
          </span>
          <Tooltip label={t('shell.project.newConversation', { name: project.name })}>
            <NavLink
              to={newSessionHref(project.id)}
              onClick={onNavigate}
              aria-label={t('shell.project.newConversation', { name: project.name })}
              className="inline-flex size-7 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-surface-high hover:text-ink pointer-coarse:size-11"
            >
              <Plus size={14} />
            </NavLink>
          </Tooltip>

          {/* Pour tout le monde, à la différence d'avant #51 : sa première entrée fait
              entrer dans le projet, et au doigt c'est le seul chemin. */}
          <Menu
            open={rowMenu.open}
            onOpenChange={rowMenu.onOpenChange}
            trigger={
              <IconButton label={t('shell.project.actions', { name: project.name })} size="sm">
                <MoreHorizontal size={14} />
              </IconButton>
            }
          >
            <MenuItem icon={<Focus size={14} />} onSelect={() => setProjectFocus(project.id)}>
              {t('shell.project.focusOnly')}
            </MenuItem>
            {project.isOwner ? (
              <>
                <MenuSeparator />
                <ProjectMenuEntries project={project} onNavigate={onNavigate} onRename={() => setEditing(true)} />
              </>
            ) : null}
          </Menu>
        </span>

        <TooltipButton
          type="button"
          onClick={onToggle}
          aria-label={open ? t('shell.project.collapse', { name: project.name }) : t('shell.project.expand', { name: project.name })}
          aria-expanded={open}
          className="flex size-11 shrink-0 items-center justify-center rounded text-ink-faint hover:text-ink md:size-6 pointer-coarse:size-11"
        >
          <ChevronRight size={14} className={cx('transition-transform', open && 'rotate-90')} />
        </TooltipButton>
      </div>

      {open ? (
        /*
          Le filet qui tient le contenu d'un projet prend sa couleur.

          C'est le seul endroit où elle travaille quand le projet a une image : la
          pastille de `ProjectAvatar`, son unique rendu jusqu'ici, ne paraît qu'à défaut
          de logo. Un filet déjà présent plutôt qu'une surface de plus — la colonne a
          son compte de couleurs, et celle-ci n'a pas à crier : mêlée au trait de
          séparation, elle marque le bloc d'un projet sans se lire comme un état.

          Rien pour qui n'a rien choisi : `null` veut dire « l'accent du thème », et un
          filet d'accent sous chaque projet ne distinguerait plus personne.
        */
        <div
          className="mb-1 ml-3 border-l border-line pl-1.5"
          style={project.color
            ? { borderColor: `color-mix(in oklch, var(--sg-line), ${project.color} 70%)` }
            : undefined}
        >
          {/* Plus aucun sous-lien de vue, et plus d'en-tête « Sessions » : les onglets
              portent les vues, et sous un projet déplié il n'y a que des sessions, ce que
              le filet de couleur dit déjà. */}
          <ProjectBody project={project} conversations={conversations} onNavigate={onNavigate} />
        </div>
      ) : null}
    </li>
  )
}

/**
 * Les sessions d'un projet, ou des fils libres : ce qu'un groupe de l'arbre montre une
 * fois déplié, et ce que montre le mode projet sous sa ligne.
 */
/** PROTOTYPE JETABLE (#352) : sous un projet, ses sessions ou ses cartes, selon la bascule. */
function ProjectBody({ project, conversations, onNavigate, fit = false }: { project: ProjectDto; conversations: ConversationDto[]; onNavigate: () => void; fit?: boolean }) {
  const [arrange] = useSidebarArrange()
  return arrange === 'cards'
    ? <ProjectCardTree project={project} conversations={conversations} onNavigate={onNavigate} />
    : <ProjectSessions conversations={conversations} projectId={project.id} onNavigate={onNavigate} fit={fit} />
}

/** L'aperçu d'un projet dans l'arbre, et ce qu'ajoute « Voir plus ». */
const PREVIEW = 5
const MORE = 10

function ProjectSessions({ conversations, projectId, onNavigate, fit = false }: {
  conversations: ConversationDto[]
  /** `null` : les fils libres. */
  projectId: string | null
  onNavigate: () => void
  /** PROTOTYPE (#352) : seul le mode un projet s'ajuste à la hauteur ; l'arbre montre un aperçu. */
  fit?: boolean
}) {
  const t = useTranslate()
  const openConversationId = useOpenConversationId()
  /*
    Le groupe liste **toutes** les sessions du projet, actives comprises. Elles en
    étaient retirées tant qu'elles figuraient dans l'activité, pour ne pas les écrire
    deux fois — mais une session qu'un agent vient de lancer naissait alors invisible
    de son propre projet, et n'y apparaissait qu'une fois calmée. Un sommaire de projet
    qui perd sa ligne au moment où elle devient intéressante ne sert plus à rien ;
    l'activité, elle, est un triage transversal, et la répétition est son prix.

    Les tirs planifiés restent dehors : une tâche horaire poserait vingt-quatre lignes
    par jour. Le groupe ne montre donc que les sessions, et le lieu *Planifiées* juste
    au-dessus les tâches elles-mêmes — jamais ce qu'elles ont lancé. C'est la décision de
    la carte #35, prise quand la colonne dépliait encore les vues d'un projet sous sa
    ligne ; la carte #31 a depuis retiré ces sous-liens, et l'historique des tirs, sur la
    vue *Planifiées* du projet, est devenu l'unique route vers le fil d'un tir.
  */
  const sessions = useMemo(
    () => conversations.filter((entry) => !entry.archivedAt && !entry.scheduleId),
    [conversations],
  )
  // Le total que compte la ligne de fin, archivées comprises : c'est ce que montre la page.
  const total = useMemo(() => conversations.filter((entry) => !entry.scheduleId).length, [conversations])
  // Le réglage « Sessions dans la sidebar » : ajusté à la hauteur, ou 10 / 20 / 50.
  const measured = useSessionBudget()
  const limit = useSessionLimit()
  /*
    PROTOTYPE (#352) — dans l'arbre, « Ajuster à la hauteur » partageait la colonne entre
    tous les projets dépliés ; à huit, leurs lignes fixes la remplissaient seules et
    chaque projet tombait à zéro session. L'arbre montre donc un aperçu, comme le font
    GitHub ou Notion : l'ouverte et celles qui attendent toujours, puis les plus récentes
    jusqu'à PREVIEW, et « Voir plus » déplie sur place. L'ajustement reste au mode un projet.
  */
  const [extra, setExtra] = useState(0)
  const budget = fit ? measured : (limit === 'fit' ? PREVIEW : limit) + extra
  const visible = cutToBudget(sessions, budget, openConversationId)

  return (
    <>
      {/* Plus aucun sous-lien de vue, et plus d'en-tête « Sessions » : les onglets
          portent les vues — c'est la fin de l'hésitation « je clique le sous-lien ou
          l'onglet ? » — et sous un projet déplié il n'y a que des sessions, ce que
          le filet de couleur dit déjà. Le `+` qui créait une conversation est
          remonté sur la ligne du projet, où le survol l'offre. */}
      {sessions.length === 0 ? (
        <EmptyLine className="px-2.5 py-1">{t('shell.conversations.empty')}</EmptyLine>
      ) : (
        <ul data-session-list={fit ? '' : undefined} data-cut={fit ? visible.length < sessions.length : undefined}>
          {visible.map((conversation) => (
            <ConversationLine key={conversation.id} conversation={conversation} onNavigate={onNavigate} />
          ))}
        </ul>
      )}

      {!fit && visible.length < sessions.length ? (
        <button type="button" onClick={() => setExtra((value) => value + MORE)} className="flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-xs text-ink-faint transition-colors hover:bg-accent-wash/60 hover:text-ink pointer-coarse:h-11">
          <span className="flex w-4 shrink-0 justify-center"><ChevronDown size={14} /></span>
          <span className="min-w-0 flex-1 truncate">Voir plus</span>
          <span className="shrink-0 tabular-nums">{Math.min(MORE, sessions.length - visible.length)}</span>
        </button>
      ) : null}
      {/* Une seule ligne de fin : « N autres sessions… » et la section des archivées
          disaient la même chose que la page des sessions, qui montre aussi les archivées. */}
      {total > visible.length ? (
        <AllSessionsLine
          to={`/sessions?projet=${projectId ?? NO_PROJECT}`}
          label={t(projectId === null ? 'shell.sessions.all.loose' : 'shell.sessions.all.project')}
          count={total}
          onNavigate={onNavigate}
        />
      ) : null}
    </>
  )
}

/**
 * Les entrées du `⋯` d'un projet que l'on possède, les mêmes dans l'arbre et sur la ligne
 * du mode projet : ses onglets, toutes ses sessions, ses réglages, le renommer.
 */
function ProjectMenuEntries({ project, onNavigate, onRename }: {
  project: ProjectDto
  onNavigate: () => void
  onRename: () => void
}) {
  const t = useTranslate()
  const navigate = useNavigate()
  const go = (path: string) => { onNavigate(); navigate(path) }
  return (
    <>
      {/* Les onglets dans l'ordre de la rangée, et seulement ici : la colonne n'a pas la
          rangée sous les yeux, donc le menu est le seul chemin direct vers un onglet
          sans passer par l'Aperçu. Plus de couleur : elle vit dans Réglages › Général. */}
      {/* PROTOTYPE (#352) : les onglets Aperçu, Travail, Tableau et Jalons n'existent plus ;
          le projet est sa page de cartes, avec Actions et Réglages. */}
      <MenuItem icon={<Zap size={14} />} onSelect={() => go(`/cartes/${project.id}/actions`)}>
        Actions
      </MenuItem>
      <MenuItem icon={<MessagesSquare size={14} />} onSelect={() => go(`/sessions?projet=${project.id}`)}>
        {t('shell.sessions.all.project')}
      </MenuItem>
      <MenuSeparator />
      <MenuItem icon={<Settings size={14} />} onSelect={() => go(`/cartes/${project.id}/reglages`)}>
        {t('shell.project.settings')}
      </MenuItem>
      <MenuItem icon={<Pencil size={14} />} onSelect={onRename}>
        {t('shell.rename')}
      </MenuItem>
    </>
  )
}

/**
 * Le projet affiché suit la conversation qu'on ouvre (#51) : ouvrir un fil d'un autre
 * projet ramène la colonne sur le sien. Un choix fait à la main par ⇅ tient tant qu'on
 * n'ouvre pas d'autre fil — un rechargement non plus ne le défait pas.
 *
 * Monté par la colonne et non par ce lieu : un fil ouvert depuis *Fils* ou la palette
 * compte aussi, et on retrouve son projet en revenant à *Projets*. Rien en mode arbre :
 * le projet du fil ouvert s'y déplie déjà d'office.
 */
export function useFocusFollowsConversation(conversations: ConversationDto[]) {
  const openId = useOpenConversationId()
  const open = conversations.find((entry) => entry.id === openId)
  // `undefined` tant que le fil n'est pas chargé : rien ne bouge sur une liste en route.
  const target = open ? open.projectId : undefined
  /** Le fil déjà pris en compte : celui qu'on a sous les yeux au chargement l'est. */
  const followed = useRef(openId)
  useEffect(() => {
    if (target === undefined || followed.current === openId) return
    followed.current = openId
    if (currentProjectFocus() !== undefined) setProjectFocus(target)
  }, [openId, target])
}

/**
 * Le mode projet : **une ligne**, puis les conversations du projet, directement.
 *
 * - l'**avatar et le nom** sont posés comme dans l'arbre — l'avatar sur la colonne
 *   d'icônes, le nom sur celle des titres — et ouvrent l'Aperçu ;
 * - **+** et **⋯** sont ceux de l'arbre ;
 * - **⇅ en bout de ligne**, là où l'arbre a son chevron, ouvre la liste des projets :
 *   « Tous les projets » en haut, qui revient à l'arbre, puis *Sans projet*, puis chaque
 *   projet dans l'ordre de l'arbre, avec son point de nouveauté. Un point sur ⇅ dit
 *   qu'il y a du nouveau ailleurs.
 *
 * Le ⇅ était en tête : il prenait la colonne d'icônes, repoussait l'avatar et décalait
 * le nom de celui des sessions dessous — au doigt, avec sa cible de 44 px, de 36 px.
 *
 * Ni Tableau, ni Worktrees, ni Planifiées en lignes dessous : ils sont dans le ⋯ et sur la
 * page du projet. Réordonner les projets se fait dans l'arbre.
 */
function FocusedProject({ project, projects, conversations, onNavigate }: {
  /** `null` : les fils libres. */
  project: ProjectDto | null
  projects: ProjectDto[]
  conversations: ConversationDto[]
  onNavigate: () => void
}) {
  const t = useTranslate()
  const updateProject = useUpdateProject()
  const openConversationId = useOpenConversationId()
  const [editing, setEditing] = useState(false)
  const projectId = project?.id ?? null
  const mine = useMemo(
    () => conversations.filter((entry) => entry.projectId === projectId),
    [conversations, projectId],
  )
  const elsewhere = useMemo(
    () => conversations.filter((entry) => entry.projectId !== projectId && !entry.archivedAt && !entry.scheduleId),
    [conversations, projectId],
  )
  const newElsewhere = useHasUnread(elsewhere, openConversationId)
  const name = project?.name ?? t('destination.none')

  const commitRename = (draft: string) => {
    setEditing(false)
    const next = draft.trim()
    if (project && next && next !== project.name) updateProject.mutate({ id: project.id, name: next })
  }

  return (
    // Un peu d'air sous le filet de la section. La ligne n'a pas de fond au survol :
    // elle porte quatre gestes (nom, +, ⋯, ⇅) qui ont chacun le leur, et un fond commun
    // collait au filet et doublait celui des boutons.
    <div className="px-2 pt-2 pb-4">
      <div
        data-project-focus
        // Les marges de la ligne d'un projet dans l'arbre : le ⇅ tombe à l'aplomb de
        // son chevron, le ⋯ et le + à l'aplomb des siens.
        className="group mb-1 flex h-11 items-center gap-0.5 pr-1 text-ink md:h-9 pointer-coarse:h-11 pointer-coarse:pr-0"
      >
        {editing && project ? (
          <RenameInput
            value={project.name}
            onCommit={commitRename}
            onCancel={() => setEditing(false)}
            className="h-7 min-w-0 flex-1 rounded border border-accent bg-sunken px-1.5 text-sm text-ink outline-none"
          />
        ) : project ? (
          <NavLink
            to={`/p/${project.id}`}
            onClick={onNavigate}
            title={project.name}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-md px-2.5 text-sm font-semibold transition-colors hover:bg-surface-high"
          >
            <ProjectAvatar project={project} className="size-4" />
            <span className="truncate">{project.name}</span>
          </NavLink>
        ) : (
          <span className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-2.5 text-sm font-semibold">
            <MessagesSquare size={16} className="shrink-0 text-ink-faint" />
            <span className="truncate">{name}</span>
          </span>
        )}

        <Tooltip label={project ? t('shell.project.newConversation', { name }) : t('shell.conversation.new')}>
          <NavLink
            to={newSessionHref(project?.id)}
            onClick={onNavigate}
            aria-label={project ? t('shell.project.newConversation', { name }) : t('shell.conversation.new')}
            className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-surface-high hover:text-ink pointer-coarse:size-11"
          >
            <Plus size={14} />
          </NavLink>
        </Tooltip>

        {project?.isOwner ? (
          <Menu
            trigger={
              <IconButton label={t('shell.project.actions', { name })} size="sm">
                <MoreHorizontal size={14} />
              </IconButton>
            }
          >
            <ProjectMenuEntries project={project} onNavigate={onNavigate} onRename={() => setEditing(true)} />
          </Menu>
        ) : null}

        <Menu
          align="end"
          trigger={
            <button
              type="button"
              aria-label={newElsewhere ? t('shell.focus.switchNew') : t('shell.focus.switch')}
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-surface-high hover:text-ink pointer-coarse:size-11"
            >
              {/* Le point s'accroche à l'icône et non au coin du bouton : au doigt, le
                  bouton fait 44 px et le point flottait loin d'elle. */}
              <span className="relative">
                <ChevronsUpDown size={14} />
                {newElsewhere ? (
                  <span aria-hidden className="absolute -top-1.5 -right-1.5"><SessionStateDot state="unread" labelled={false} /></span>
                ) : null}
              </span>
            </button>
          }
        >
          <MenuItem icon={<ListTree size={14} />} onSelect={() => setProjectFocus(undefined)}>
            {t('shell.focus.all')}
          </MenuItem>
          <MenuSeparator />
          <FocusChoice
            label={t('destination.none')}
            icon={<MessagesSquare size={14} />}
            current={projectId === null}
            conversations={conversations.filter((entry) => entry.projectId === null && !entry.archivedAt)}
            onSelect={() => setProjectFocus(null)}
          />
          {projects.map((entry) => (
            <FocusChoice
              key={entry.id}
              label={entry.name}
              icon={<ProjectAvatar project={entry} className="size-3.5" />}
              current={entry.id === projectId}
              conversations={conversations.filter((item) => item.projectId === entry.id && !item.archivedAt && !item.scheduleId)}
              onSelect={() => setProjectFocus(entry.id)}
            />
          ))}
        </Menu>
      </div>

      {project ? <ProjectBody project={project} conversations={mine} onNavigate={onNavigate} fit /> : <ProjectSessions conversations={mine} projectId={null} onNavigate={onNavigate} fit />}
    </div>
  )
}

/** Une entrée de la liste ⇅, avec le point de nouveauté de son projet. */
function FocusChoice({ label, icon, current, conversations, onSelect }: {
  label: string
  icon: ReactNode
  current: boolean
  conversations: ConversationDto[]
  onSelect: () => void
}) {
  const t = useTranslate()
  const openConversationId = useOpenConversationId()
  const fresh = useHasUnread(conversations, openConversationId)
  return (
    <MenuItem icon={icon} onSelect={onSelect}>
      <span className="flex min-w-0 items-center gap-2">
        <span className={cx('min-w-0 flex-1 truncate', current && 'font-semibold')}>{label}</span>
        {fresh ? <span title={t('shell.project.unread')}><SessionStateDot state="unread" labelled={false} /></span> : null}
      </span>
    </MenuItem>
  )
}
