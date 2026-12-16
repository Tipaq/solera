import {
  BookOpen,
  CalendarClock,
  CalendarPlus,
  ExternalLink,
  File,
  FileSearch,
  FolderOpen,
  MessageSquare,
  MessagesSquare,
  PanelRight,
  Play,
  Plug,
  Plus,
  RotateCw,
  Settings,
  ShieldQuestion,
  Square,
  SquareKanban,
  SquareTerminal,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import {
  SEARCH_MIN_QUERY,
  type ContentMatchDto,
  type ActionDto,
  type ConversationDto,
  type FuzzyField,
  type PaletteContentGroupDto,
  type PaletteContentScope,
  type ProjectActionDto,
} from '@solera/protocol'
import { newActionParam } from '../lib/action-panel'
import { actionView, describeActionState, useActions, useRunAction } from '../lib/actions'
import { cardHref } from '../lib/card-refs'
import { useCardSearch } from '../lib/cards'
import { conversationPath, useOpenConversationId } from '../lib/conversation-route'
import { useAllConversations } from '../lib/conversations'
import { librarySessionsHref, newSessionHref, projectPageHref } from '../lib/hrefs'
import { revealLine } from '../lib/editor-reveal'
import { isMarkdownPath, setMarkdownView } from '../lib/markdown-view'
import { pluralOf, useTranslate, type MessageKey } from '../lib/i18n'
import { useInstance } from '../lib/instance'
import { NEW_PARAM } from '../lib/place'
import { useProjects } from '../lib/projects'
import { describeTransport, useMcpServers } from '../lib/mcp'
import { contentScopes, fileFields, rankByFields, usePaletteCatalog, usePaletteContent, usePaletteFiles } from '../lib/palette'
import { splitExcerpt, useMessageSearch } from '../lib/search'
import { useCurrentUser } from '../lib/session'
import { openSettings } from '../lib/settings-dialog'
import { openTab } from '../lib/editor-tabs'
import { openPanelOnArrival, setPanelOpen, setPanelTab, showTerminal, type PanelTab } from '../lib/panel'
import { projectScope } from '../lib/workspace-scope'
import { visibleSections } from './settings/sections'
import { AgentIcon } from './AgentIcon'
import { cx, EmptyLine, IconButton, Modal, Spinner } from '@solera/ui'
import { SearchLine } from './SearchLine'
import { splitPath } from '../lib/paths'

/**
 * La palette : chercher, et lancer ce qui ne tient nulle part ailleurs.
 *
 * Elle ne cherchait que les conversations et les messages. C'est ce qui enfermait des
 * fonctions dès qu'on a posé « un domicile par chose » : une carte, une tâche
 * planifiée, un réglage n'étaient atteignables que par le chemin qui y mène. Douze
 * familles désormais, groupées, chacune repliée à trois lignes — une liste à plat de
 * quarante résultats ne se lit pas, et le groupe dit déjà de quelle nature est ce
 * qu'on regarde. Une famille de plus s'ajoute à `FamilyId`, à `GROUP_LABELS` et à la
 * liste de la recherche générale, et nulle part ailleurs.
 *
 * Le classement est la correspondance floue du serveur (`@solera/protocol`), et les
 * fichiers viennent de tous les projets visibles : chercher un fichier ne demande plus
 * d'ouvrir d'abord son projet.
 *
 * C'est aussi le filet du réglage *Affichage* : un lieu décroché de la colonne reste
 * ici, et c'est ce qui autorise à le décrocher.
 *
 * Cinq préfixes vont droit à une famille, et le pied les rappelle — un raccourci
 * qu'on ne lit nulle part n'existe pas.
 *
 * Le contenu des fichiers s'y cherche aussi (#462), depuis que le panneau n'a plus
 * d'onglet Recherche. Son périmètre suit la page : le dossier de la session ouverte, le
 * projet sous les yeux, ou tous les projets ; une pastille l'affiche et l'élargit.
 */

/** Les notes du vault n'existent pas encore (carte #15) : la famille est prévue, vide. */
type FamilyId =
  | 'resume'
  | 'actions'
  | 'projectActions'
  | 'notes'
  | 'conversations'
  | 'messages'
  | 'projects'
  | 'cards'
  | 'settings'
  | 'commands'
  | 'files'
  | 'content'
  | 'skills'
  | 'mcp'

const PREFIXES: { char: string; family: FamilyId; labelKey: MessageKey }[] = [
  { char: '>', family: 'commands', labelKey: 'palette.prefix.commands' },
  { char: '#', family: 'cards', labelKey: 'palette.prefix.cards' },
  { char: '@', family: 'projects', labelKey: 'palette.prefix.projects' },
  { char: '/', family: 'files', labelKey: 'palette.prefix.files' },
  { char: '?', family: 'content', labelKey: 'palette.prefix.content' },
]

/** Au-delà, une famille repousse les suivantes sous la ligne de flottaison. */
const PER_FAMILY = 3
/** Dépliée, une famille reste bornée : la palette n'est pas une page de résultats. */
const EXPANDED = 12

interface Item {
  key: string
  icon: ReactNode
  label: string
  /** À droite de la ligne : le projet, le dossier, la section — d'où vient la chose. */
  meta?: string
  /** Le passage trouvé, sous le titre. Les messages seuls en ont un. */
  excerpt?: ReactNode
  run: () => void
}

interface Group {
  id: FamilyId
  label: string
  items: Item[]
  /** Nombre trouvé avant le repli, pour écrire « 4 de plus ». */
  total: number
  /** Une remarque sous les lignes : une recherche arrêtée avant la fin. */
  note?: string
}

export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useTranslate()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { data: user } = useCurrentUser()
  const { data: conversations } = useAllConversations()
  const { data: projects } = useProjects()
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [expanded, setExpanded] = useState<FamilyId | null>(null)
  /**
   * Le périmètre choisi à la pastille, `null` pour celui que donne la page. Gardé par
   * sa valeur et non par son rang : la liste des périmètres change quand la session
   * finit de charger, et la pastille ne doit pas changer de libellé sans clic.
   */
  const [chosenScope, setChosenScope] = useState<PaletteContentScope | null>(null)
  const list = useRef<HTMLDivElement>(null)

  const prefix = PREFIXES.find((entry) => query.startsWith(entry.char)) ?? null
  const term = (prefix ? query.slice(1) : query).trim()
  const searching = term.length >= SEARCH_MIN_QUERY

  /**
   * Le projet et la conversation sous les yeux, qui donnent leur destination aux
   * gestes et leur portée aux fichiers. Lus dans l'adresse plutôt que remontés par la
   * coque : la palette s'ouvre depuis n'importe quelle vue, et l'adresse est ce que
   * toutes ont en commun. `/cartes/:id` est la page du projet, `/cartes/:id/:n` celle
   * d'une carte ; `/p/:id/…` ne porte plus que les sessions et d'anciennes vues.
   */
  const conversationId = useOpenConversationId() ?? null
  const conversation = conversationId ? conversations?.find((entry) => entry.id === conversationId) : undefined
  const place = /^\/(cartes|p)\/([^/]+)(?:\/([^/]+))?/.exec(pathname)
  const projectId = place?.[2] ?? conversation?.projectId ?? null
  const onProjectPage = place?.[1] === 'cartes' && place[3] === undefined
  /**
   * Les vues qui montent le panneau du projet, où un fichier s'ouvre sans quitter la
   * page : la page du projet, et Travail et Actions tant qu'ils existent. Une session a
   * le sien. La page d'une carte et le brouillon n'en ont pas, et un panneau « ouvert »
   * qu'une vue ne monte pas resterait sans bouton pour le refermer.
   */
  const onPanelView = onProjectPage || (place?.[1] === 'p' && (place[3] === 'travail' || place[3] === 'actions'))
  const panelHere = conversationId !== null || onPanelView

  const contentContext = useMemo(
    () => ({
      conversationId,
      projectId,
      inWorktree: Boolean(conversation?.worktreeId),
      worktreeGone: conversation?.worktreeGone ?? false,
    }),
    [conversation?.worktreeGone, conversation?.worktreeId, conversationId, projectId],
  )
  const scopes = contentScopes(contentContext)
  const scope = chosenScope && scopes.includes(chosenScope) ? chosenScope : (scopes[0] ?? 'all')

  // Un fichier se cherche dès la première lettre derrière `/` : le préfixe dit déjà ce
  // qu'on veut, et un nom de fichier se tape court.
  const fileTerm = prefix?.family === 'files' ? term : searching ? term : ''
  const { data: messages, isFetching } = useMessageSearch(open && !prefix ? term : '')
  const { data: cards } = useCardSearch(term, open && (!prefix || prefix.family === 'cards'))
  const { data: files, isFetching: filesFetching } = usePaletteFiles(
    open && (!prefix || prefix.family === 'files') ? fileTerm : '',
    conversationId,
  )
  // Le contenu se cherche derrière `?`, ou avec le reste dès que la saisie suffit.
  const contentTerm = prefix?.family === 'content' || (!prefix && searching) ? term : ''
  const { data: content, error: contentError, isFetching: contentFetching } = usePaletteContent(open ? contentTerm : '', scope, contentContext)
  const { data: catalog } = usePaletteCatalog(open)
  const { data: mcp } = useMcpServers()
  const { data: projectActions } = useActions()
  // `mutate` est stable, pas l'objet de la mutation : les résultats ne se refont pas à
  // chaque rendu.
  const { mutate: startAction } = useRunAction()

  // Rouvrir la palette doit repartir d'une page blanche : la recherche précédente
  // répondait à une intention qui n'est plus celle du moment.
  useEffect(() => {
    if (!open) {
      setQuery('')
      setActive(0)
      setExpanded(null)
      setChosenScope(null)
    }
  }, [open])

  const close = useCallback(() => onOpenChange(false), [onOpenChange])
  const go = useCallback(
    (to: string) => {
      close()
      navigate(to)
    },
    [close, navigate],
  )

  const projectNames = useMemo(
    () => new Map((projects ?? []).map((project) => [project.id, project.name])),
    [projects],
  )
  const scopeLabel =
    scope === 'session'
      ? t('palette.scope.session')
      : scope === 'project'
        ? t('palette.scope.project', { name: (projectId ? projectNames.get(projectId) : undefined) ?? '' })
        : t('palette.scope.all')

  const { data: instance } = useInstance()
  const sections = useMemo(
    () => visibleSections(user?.isAdmin, instance?.capabilities),
    [user?.isAdmin, instance?.capabilities],
  )

  /**
   * Ce qui se lit à droite de la ligne d'un fil : son projet, ou le fait qu'il n'en a
   * pas. Les fils libres ne sont pas un cas à taire — c'est le premier groupe de la
   * colonne, et la palette doit les y désigner comme les autres.
   */
  const groupName = useCallback(
    (conversation: ConversationDto): string | undefined =>
      conversation.projectId === null
        ? t('destination.none')
        : projectNames.get(conversation.projectId),
    [projectNames, t],
  )

  /** Les gestes, et tout ce qui s'exécute plutôt que de s'ouvrir. */
  const commands = useMemo((): Item[] => {
    const entries: Item[] = [
      {
        key: 'cmd-new-conversation',
        icon: <Plus size={14} />,
        label: t('palette.action.newConversation'),
        // Sans projet sous les yeux, c'est un fil libre : il n'appartient à rien, et
        // c'est le défaut depuis la carte #14. Plus besoin de retomber sur l'accueil.
        run: () => go(newSessionHref(projectId)),
      },
      {
        key: 'cmd-new-project',
        icon: <FolderOpen size={14} />,
        label: t('palette.action.newProject'),
        run: () => go('/projects/new'),
      },
      {
        key: 'cmd-all-sessions',
        icon: <MessagesSquare size={14} />,
        label: t('palette.sessions.all'),
        run: () => go(librarySessionsHref()),
      },
    ]

    const projectName = projectId ? projectNames.get(projectId) : undefined
    if (projectId && projectName !== undefined) {
      entries.push({
        key: 'cmd-project-sessions',
        icon: <MessagesSquare size={14} />,
        label: t('palette.sessions.project', { name: projectName }),
        run: () => go(projectPageHref(projectId, 'sessions')),
      })
    }
    // Une tâche d'agent se crée dans un projet : sans projet sous les yeux, le geste n'a
    // pas de destination et proposer une page vide serait un cul-de-sac.
    if (projectId) {
      entries.push({
        key: 'cmd-new-agent-task',
        icon: <CalendarPlus size={14} />,
        label: t('palette.action.newAgentTask'),
        // L'onglet Actions s'ouvre sur l'éditeur d'une tâche d'agent.
        run: () => go(projectPageHref(projectId, 'actions', { [NEW_PARAM]: newActionParam('agent') })),
      })
    }
    if (projectId && !onProjectPage) {
      entries.push({
        key: 'cmd-project-page',
        icon: <SquareKanban size={14} />,
        label: t('palette.action.projectPage'),
        run: () => go(projectPageHref(projectId)),
      })
    }
    // Le panneau de la page du projet n'a pas de bouton : on l'appelle d'ici, comme
    // le ferait un fichier ouvert.
    if (onPanelView) {
      entries.push({
        key: 'cmd-panel',
        icon: <PanelRight size={14} />,
        label: t('palette.action.panel'),
        run: () => {
          close()
          setPanelOpen(true)
        },
      })
    }

    entries.push({
      key: 'cmd-settings',
      icon: <Settings size={14} />,
      label: t('palette.action.settings'),
      run: () => {
        close()
        openSettings()
      },
    })

    return entries
  }, [close, go, onPanelView, onProjectPage, projectId, projectNames, t])

  /**
   * Rejoindre la page d'un projet, panneau ouvert sur `tab`. L'arrivée rend au panneau
   * l'état de sa nouvelle page : c'est celui-là qu'on écrit.
   */
  const goToPanelOf = useCallback(
    (target: string, tab: PanelTab) => {
      const path = projectPageHref(target)
      openPanelOnArrival(path, tab)
      navigate(path)
    },
    [navigate],
  )

  /**
   * Ouvrir un fichier dans le panneau de son projet. Celui d'un autre projet, ou vu
   * depuis une page sans panneau, fait d'abord aller à la page de ce projet : c'est elle
   * qui monte le panneau sans qu'il faille choisir une session.
   */
  const openFile = useCallback(
    (fileProject: string, path: string) => {
      close()
      const here = fileProject === projectId && panelHere
      openTab(here && conversationId ? conversationId : projectScope(fileProject), path)
      if (here) {
        setPanelTab('files')
        setPanelOpen(true)
        return
      }
      goToPanelOf(fileProject, 'files')
    },
    [close, conversationId, goToPanelOf, panelHere, projectId],
  )

  /**
   * Ouvrir un fichier trouvé par son contenu, à la ligne. Le dossier d'une session
   * s'ouvre dans son panneau, la racine d'un projet dans celui de sa page : le même
   * chemin relatif y désigne deux fichiers différents quand la session est en worktree.
   */
  const openContent = useCallback(
    (target: Pick<PaletteContentGroupDto, 'projectId' | 'conversationId'>, path: string, line: number) => {
      close()
      const panelScope = target.conversationId ?? (target.projectId ? projectScope(target.projectId) : null)
      if (!panelScope) return
      openTab(panelScope, path)
      revealLine(panelScope, path, line)
      // Une ligne ne se montre que dans la source : le rendu d'un markdown n'en a pas.
      if (isMarkdownPath(path)) setMarkdownView('source')
      const here = target.conversationId
        ? target.conversationId === conversationId
        : target.projectId === projectId && onPanelView
      if (here) {
        setPanelTab('files')
        setPanelOpen(true)
      } else if (target.conversationId) {
        const path = conversationPath({ id: target.conversationId, projectId: target.projectId })
        openPanelOnArrival(path, 'files')
        navigate(path)
      } else if (target.projectId) {
        goToPanelOf(target.projectId, 'files')
      }
    },
    [close, conversationId, goToPanelOf, navigate, onPanelView, projectId],
  )

  /**
   * Le geste d'une action de projet. Dans le projet sous les yeux et sur une vue qui
   * monte le panneau, elle se joue là où l'on est, worktree de la conversation compris ;
   * ailleurs, on rejoint d'abord Travail de son projet, et elle se joue à sa racine.
   * Relire ouvre l'onglet *Actions*, où la commande se lit avant de partir.
   */
  const runProjectAction = useCallback(
    (action: ProjectActionDto, op: ProjectActionOp) => {
      close()
      if (op === 'open') {
        const href = actionView(action).href
        if (href) window.open(href, '_blank', 'noreferrer')
        return
      }
      const here = action.projectId === projectId && panelHere
      if (!here) {
        goToPanelOf(action.projectId, op === 'output' ? 'terminals' : 'actions')
      }
      if (op === 'review') {
        setPanelTab('actions')
        setPanelOpen(true)
      } else if (op === 'output') {
        if (action.lastRun) showTerminal(action.lastRun.terminalId)
      } else {
        startAction({ action, op, conversationId: here ? (conversationId ?? undefined) : undefined })
      }
    },
    [close, conversationId, goToPanelOf, panelHere, projectId, startAction],
  )

  const groups = useMemo((): Group[] => {
    const limit = (id: FamilyId, items: Item[]): Group => ({
      id,
      label: t(GROUP_LABELS[id]),
      items: items.slice(0, expanded === id ? EXPANDED : PER_FAMILY),
      total: items.length,
    })

    /**
     * Quand la recherche trouve plus de sessions que la palette n'en montre, une
     * dernière ligne mène à la page Sessions, la recherche déjà posée : la palette
     * n'est pas une page de résultats, celle-là l'est. Elle compte dans le total, sans
     * quoi « N de plus » oublierait la session qu'elle pousse hors de la liste.
     */
    const withSessionsPage = (group: Group): Group =>
      group.total > group.items.length
        ? {
            ...group,
            total: group.total + 1,
            items: [
              ...group.items,
              {
                key: 'c-all-results',
                icon: <MessagesSquare size={14} />,
                label: t(`palette.sessions.results.${pluralOf(group.total)}`, { count: group.total }),
                run: () => go(librarySessionsHref(term)),
              },
            ],
          }
        : group

    /** Une phrase se cherche par morceaux et initiales, pas en lettres éparses. */
    const sentence = (text: string): FuzzyField => ({ text, weight: 1, mode: 'words' })
    /** Le contexte d'une ligne, son projet surtout, ne fait que restreindre. */
    const context = (text: string | undefined): FuzzyField[] =>
      text ? [{ text, weight: 0.35, mode: 'strict' }] : []
    const byScore = <T,>(source: T[], text: (entry: T) => string): T[] =>
      rankByFields(source, term, (entry) => [sentence(text(entry))])

    const conversationItems = (source: NonNullable<typeof conversations>): Item[] =>
      source.map((conversation) => ({
        key: `c-${conversation.id}`,
        icon: <AgentIcon agent={conversation.agent} size={14} />,
        label: conversation.title,
        meta: groupName(conversation),
        run: () => go(conversationPath(conversation)),
      }))

    const cardItems = (): Item[] =>
      (cards?.cards ?? []).map((card) => ({
        key: `card-${card.id}`,
        icon: <SquareKanban size={14} />,
        label: `#${card.number} ${card.title}`,
        meta: projectNames.get(card.projectId),
        run: () => go(cardHref(card.projectId, card.number)),
      }))

    /**
     * Les actions, une ligne par geste que leur état permet : un service en marche
     * s'ouvre, s'arrête et se relance, il ne se « lance » pas une seconde fois. Une tâche
     * d'agent n'a qu'une ligne, qui ouvre l'onglet Actions de son projet.
     */
    const actionItems = (source: ActionDto[]): Item[] =>
      source.flatMap((action): Item[] => {
        if (action.type === 'agent') {
          return [
            {
              key: `pt-${action.id}`,
              icon: <CalendarClock size={14} />,
              label: action.name,
              // Une tâche sans projet ne se lit que dans l'onglet Actions de la Bibliothèque.
              meta: action.projectId ? projectNames.get(action.projectId) : t('destination.none'),
              run: () => go(action.projectId ? projectPageHref(action.projectId, 'actions') : '/bibliotheque/actions'),
            },
          ]
        }
        const project = projectNames.get(action.projectId)
        if (project === undefined) return []
        const view = actionView(action)
        const ops: ProjectActionOp[] =
          view.primary === 'review' ? ['review']
            : view.primary === 'stop' ? [...(view.href ? ['open' as const] : []), 'stop', 'restart']
              : view.primary === 'output' ? ['output']
                : ['run']
        const state = describeActionState(action, t)
        return ops.map((op) => ({
          key: `pa-${action.id}-${op}`,
          icon: ACTION_OPS[op].icon,
          label: t(ACTION_OPS[op].label, { label: action.label }),
          meta: action.projectId === projectId ? state : `${project} · ${state}`,
          run: () => runProjectAction(action, op),
        }))
      })
    // Une commande qui ne part qu'à sa cadence n'a pas de bouton, ici non plus ; une
    // tâche d'agent reste trouvable, où qu'elle soit.
    const visibleActions = (projectActions ?? []).filter((action) =>
      action.type === 'agent' ? !action.projectId || projectNames.has(action.projectId) : action.onDemand && projectNames.has(action.projectId),
    )

    const projectItems = (source = projects ?? []): Item[] =>
      source.map((project) => ({
        key: `p-${project.id}`,
        icon: <FolderOpen size={14} />,
        label: project.name,
        meta: project.git?.branch,
        run: () => go(projectPageHref(project.id)),
      }))

    /**
     * Les fichiers de tous les projets, reclassés ensemble avec les poids du serveur.
     * Le projet sous les yeux passe devant à pertinence égale : c'est le plus souvent
     * là qu'on cherche.
     */
    const fileItems = (): Item[] => {
      const found = (files?.projects ?? []).flatMap((group) => {
        const name = projectNames.get(group.projectId)
        return name === undefined ? [] : group.paths.map((path) => ({ projectId: group.projectId, name, path }))
      })
      return rankByFields(
        found,
        term,
        (file) => fileFields(file.path, file.name),
        (file) => (file.projectId === projectId ? 0.5 : 0),
      ).map((file) => {
        const { dir, name } = splitPath(file.path)
        return {
          key: `f-${file.projectId}-${file.path}`,
          icon: <File size={14} />,
          label: name,
          meta: dir ? `${file.name} · ${dir}` : file.name,
          run: () => openFile(file.projectId, file.path),
        }
      })
    }

    /**
     * Les lignes trouvées dans le contenu, dans l'ordre du serveur : le dossier le plus
     * proche d'abord. Une ligne par passage, son fichier et son numéro en titre.
     */
    const contentItems = (): Item[] =>
      (content?.groups ?? []).flatMap((group) => {
        const where = group.conversationId
          ? t('palette.scope.session')
          : group.projectId
            ? projectNames.get(group.projectId)
            : undefined
        return group.files.flatMap((file) => {
          const { dir, name } = splitPath(file.path)
          return file.matches.map((match) => ({
            key: `fc-${group.conversationId ?? group.projectId}-${file.path}-${match.line}`,
            icon: <FileSearch size={14} />,
            label: `${name}:${match.line}`,
            meta: [where, dir].filter(Boolean).join(' · '),
            excerpt: <MatchLine match={match} />,
            run: () => openContent(group, file.path, match.line),
          }))
        })
      })
    // Une erreur du serveur se dit comme telle : « aucun résultat » mentirait.
    const contentGroup = (items: Item[]): Group => ({
      ...limit('content', items),
      note: contentError
        ? t('palette.content.error', { message: contentError.message })
        : content?.truncated
          ? t('palette.content.truncated')
          : undefined,
    })

    // Un préfixe ne veut qu'une famille, et toute la famille : le repli à trois lignes
    // n'a de sens que quand plusieurs familles se partagent la hauteur.
    if (prefix) {
      const only: Record<string, Item[]> = {
        commands: byScore(commands, (item) => item.label),
        cards: cardItems(),
        projects: term
          ? rankByFields(projectItems(), term, (item) => [{ text: item.label, weight: 1 }])
          : projectItems(),
        files: fileItems(),
      }
      if (prefix.family === 'content') {
        const items = contentItems()
        return [{ ...contentGroup(items), items, total: items.length }]
      }
      const items = only[prefix.family] ?? []
      return [{ id: prefix.family, label: t(GROUP_LABELS[prefix.family]), items, total: items.length }]
    }

    if (!term) {
      /**
       * Au repos : ce qu'on rouvre, tous types confondus, puis les gestes. La palette
       * vide servait de sélecteur de conversations ; elle propose maintenant le
       * dernier travail quelle qu'en soit la nature, parce que c'est ce qu'on y vient
       * chercher le plus souvent.
       */
      const threads = conversations ?? []
      const board = cards?.cards ?? []
      const recent = [
        ...conversationItems(threads).map((item, index) => ({ at: threads[index]!.updatedAt, item })),
        ...cardItems().map((item, index) => ({ at: board[index]!.updatedAt, item })),
      ]
        .sort((a, b) => b.at - a.at)
        .map((entry) => entry.item)

      // Aucun « de plus » ici : *Reprendre* n'est pas une famille repliée mais une
      // courte liste de ce qui est encore chaud. Tout voir, c'est déjà la colonne.
      const resume = recent.slice(0, 5)
      // Les actions du projet sous les yeux, entre ce qu'on reprend et les gestes :
      // à l'ouverture, la palette est aussi le chemin le plus court vers un bouton.
      const here = actionItems(visibleActions.filter((action) => action.projectId === projectId))
      const rest: Group[] = [
        { id: 'resume', label: t(GROUP_LABELS.resume), items: resume, total: resume.length },
        limit('projectActions', here),
        { id: 'actions', label: t(GROUP_LABELS.actions), items: commands, total: commands.length },
      ]
      return rest.filter((group) => group.id !== 'projectActions' || group.items.length > 0)
    }

    const messageItems: Item[] = searching
      ? (messages ?? []).map((message) => {
          const conversation = (conversations ?? []).find(
            (entry) => entry.id === message.conversationId,
          )
          return {
            key: `m-${message.conversationId}-${message.seq}`,
            icon: <MessageSquare size={14} />,
            label: conversation?.title ?? '',
            meta: conversation ? groupName(conversation) : undefined,
            excerpt: (
              <>
                <span className="mr-1.5 text-meta">
                  {message.role === 'user' ? t('search.role.user') : t('search.role.agent')}
                </span>
                {splitExcerpt(message.excerpt).map((part, index) =>
                  part.hit ? (
                    // Fond franc plutôt que le lavis d'accent : la ligne sélectionnée
                    // porte déjà ce lavis, et le passage trouvé s'y confondait.
                    <mark key={index} className="rounded bg-accent/25 px-0.5 font-medium text-ink">
                      {part.text}
                    </mark>
                  ) : (
                    <span key={index}>{part.text}</span>
                  ),
                )}
              </>
            ),
            // Le `seq` ouvre le fil sur le message trouvé plutôt qu'en haut.
            run: () =>
              go(
                `${conversationPath({ id: message.conversationId, projectId: conversation?.projectId ?? null })}?seq=${message.seq}`,
              ),
          }
        })
      : []

    // La description compte aussi : « thème » doit trouver *Apparence*.
    const settingsItems: Item[] = rankByFields(sections, term, (section) => [
      sentence(t(section.labelKey)),
      { text: t(section.descriptionKey), weight: 0.5, mode: 'strict' },
    ]).map(
      (section) => ({
        key: `s-${section.id}`,
        icon: section.icon,
        label: t(section.labelKey),
        meta: t('settings.title'),
        run: () => {
          close()
          openSettings(section.id)
        },
      }),
    )

    // Un skill global n'a pas de projet ; celui d'un projet qu'on ne voit plus (archivé
    // depuis l'ouverture) est écarté plutôt que montré sans contexte.
    const skills = (catalog?.skills ?? []).filter(
      (skill) => skill.projectId === null || projectNames.has(skill.projectId),
    )
    const skillItems: Item[] = rankByFields(
      skills,
      term,
      (skill) => [
        { text: skill.name, weight: 1 },
        { text: skill.description, weight: 0.5, mode: 'strict' },
        ...context(skill.projectId ? projectNames.get(skill.projectId) : undefined),
      ],
      // Éteint, il reste trouvable, mais derrière ceux qui servent.
      (skill) => (skill.enabled ? 0 : -1),
    ).map((skill) => ({
      key: `sk-${skill.id}`,
      icon: <BookOpen size={14} />,
      label: skill.name,
      meta: [
        skill.projectId ? projectNames.get(skill.projectId) : t('palette.skill.global'),
        skill.enabled ? null : t('palette.disabled'),
      ]
        .filter(Boolean)
        .join(' · '),
      run: () => go(`/skills/${skill.id}`),
    }))

    const mcpItems: Item[] = rankByFields(
      mcp?.servers ?? [],
      term,
      (server) => [
        { text: server.name, weight: 1 },
        { text: describeTransport(server.transport), weight: 0.5, mode: 'strict' },
      ],
      (server) => (server.enabled ? 0 : -1),
    ).map((server) => ({
      key: `mcp-${server.id}`,
      icon: <Plug size={14} />,
      label: server.name,
      meta: server.enabled ? describeTransport(server.transport) : t('palette.disabled'),
      run: () => {
        close()
        openSettings('mcp')
      },
    }))

    return [
      limit('notes', []),
      withSessionsPage(
        limit(
          'conversations',
          conversationItems(
            rankByFields(conversations ?? [], term, (conversation) => [
              sentence(conversation.title),
              ...context(groupName(conversation)),
            ]),
          ),
        ),
      ),
      limit('messages', messageItems),
      limit(
        'projects',
        rankByFields(projectItems(), term, (item) => [{ text: item.label, weight: 1 }]),
      ),
      limit('cards', cardItems()),
      limit(
        'projectActions',
        actionItems(
          // Celles du projet sous les yeux passent devant à pertinence égale.
          rankByFields(
            visibleActions,
            term,
            (action) =>
              action.type === 'agent'
                ? [sentence(action.name), ...context(action.projectId ? projectNames.get(action.projectId) : undefined)]
                : [
                    sentence(action.label),
                    { text: action.command, weight: 0.4, mode: 'strict' },
                    ...context(projectNames.get(action.projectId)),
                  ],
            (action) => (action.projectId === projectId ? 0.5 : 0),
          ),
        ),
      ),
      limit('files', fileItems()),
      contentGroup(contentItems()),
      limit('skills', skillItems),
      limit('mcp', mcpItems),
      limit('settings', settingsItems),
      limit('commands', byScore(commands, (item) => item.label)),
    ].filter((group) => group.items.length > 0 || group.note !== undefined)
  }, [
    cards,
    catalog,
    close,
    commands,
    content,
    contentError,
    conversations,
    expanded,
    files,
    go,
    groupName,
    mcp,
    messages,
    openContent,
    openFile,
    prefix,
    projectId,
    projectActions,
    projectNames,
    projects,
    runProjectAction,
    searching,
    sections,
    t,
    term,
  ])

  const items = useMemo(() => groups.flatMap((group) => group.items), [groups])

  // La liste change à chaque frappe : garder l'ancien indice ferait pointer la
  // sélection sur un résultat qui n'est plus celui qu'on regardait.
  useEffect(() => setActive(0), [query, items.length])

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((index) => (items.length ? (index + 1) % items.length : 0))
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((index) => (items.length ? (index - 1 + items.length) % items.length : 0))
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      items[active]?.run()
    }
  }

  // La sélection au clavier doit rester visible quand elle sort de la zone affichée.
  useEffect(() => {
    list.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [active])

  let cursor = -1

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      // Le titre nomme le dialogue à lui seul : un `aria-label` en plus ne servirait à
      // rien, `aria-labelledby` l'emporte sur lui.
      title={t('search.title')}
      aria-describedby={undefined}
      className={cx(
        'surface fixed z-50 flex flex-col overflow-hidden border-line shadow-pop',
        'inset-0 border-0',
        'sm:inset-auto sm:top-24 sm:left-1/2 sm:max-h-[70dvh] sm:w-[min(38rem,92vw)]',
        'sm:-translate-x-1/2 sm:rounded-xl sm:border',
      )}
      onKeyDown={onKeyDown}
    >
      <SearchLine
        autoFocus
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setExpanded(null)
        }}
        label={t('search.title')}
        placeholder={t('palette.placeholder')}
        className="pt-safe"
        trailing={
          <>
            {(searching && isFetching) || (fileTerm && filesFetching) || (contentTerm && contentFetching) ? (
              <Spinner size={16} tone="faint" />
            ) : null}

            {/* Le périmètre du contenu, qui s'élargit d'un clic et revient au plus
                étroit après le plus large. Visible dès que le contenu se cherche : c'est
                quand rien n'est trouvé qu'on a besoin de l'élargir. */}
            {contentTerm ? (
              <button
                type="button"
                aria-label={t('palette.scope.label', { scope: scopeLabel })}
                title={t('palette.scope.label', { scope: scopeLabel })}
                disabled={scopes.length < 2}
                onClick={() => setChosenScope(scopes[(scopes.indexOf(scope) + 1) % scopes.length] ?? null)}
                className="max-w-40 shrink-0 truncate rounded-full border border-line px-2 py-0.5 text-meta text-ink-soft enabled:hover:border-line-strong enabled:hover:text-ink"
              >
                {scopeLabel}
              </button>
            ) : null}

            {/* Au doigt la palette occupe tout l'écran : il n'y a ni touche Échap ni
                voile à toucher à côté, donc rien pour en sortir sans ce bouton. Inutile
                au-delà, où les deux gestes existent. */}
            <IconButton label={t('search.close')} className="sm:hidden" onClick={close}>
              <X size={16} />
            </IconButton>
          </>
        }
      />

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto p-1.5 pb-safe">
        {groups.map((group) => (
          <div key={group.id} className="mb-1">
            <div className="flex items-baseline gap-2 px-2.5 pt-1.5 pb-1">
              <p className="flex-1 text-meta font-semibold tracking-wide text-ink-faint uppercase">
                {group.label}
              </p>
              {group.total > group.items.length ? (
                <button
                  type="button"
                  onClick={() => setExpanded(group.id)}
                  className="text-meta text-ink-faint hover:text-ink"
                >
                  {t('palette.more', { count: group.total - group.items.length })}
                </button>
              ) : null}
            </div>
            {group.items.map((item) => {
              cursor += 1
              const index = cursor
              return (
                <Row
                  key={item.key}
                  item={item}
                  activeRow={active === index}
                  onHover={() => setActive(index)}
                />
              )
            })}
            {group.note ? <p className="px-2.5 pt-0.5 pb-1 text-meta text-ink-faint">{group.note}</p> : null}
          </div>
        ))}

        {items.length === 0 && !groups.some((group) => group.note) ? (
          <EmptyLine className="justify-center px-2.5 py-6">
            {term.length > 0 && !searching && prefix?.family === 'content'
              ? t(`palette.content.moreChars.${pluralOf(SEARCH_MIN_QUERY - term.length)}`, { count: SEARCH_MIN_QUERY - term.length })
              : term.length > 0 && !searching && prefix?.family !== 'files'
                ? t(`search.empty.moreChars.${pluralOf(SEARCH_MIN_QUERY - term.length)}`, { count: SEARCH_MIN_QUERY - term.length })
                : t('search.empty.none')}
          </EmptyLine>
        ) : null}
      </div>

      {/* Un raccourci qu'on ne lit nulle part n'existe pas : les cinq préfixes
          sont rappelés là où l'œil revient après avoir lu les résultats. */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-3 py-2 pb-safe">
        {PREFIXES.map((entry) => (
          <button
            key={entry.char}
            type="button"
            onClick={() => setQuery(entry.char)}
            className="flex items-center gap-1.5 text-meta text-ink-faint hover:text-ink"
          >
            <kbd className="rounded border border-line px-1 font-mono">{entry.char}</kbd>
            {t(entry.labelKey)}
          </button>
        ))}
      </div>
    </Modal>
  )
}

/** Ce qu'une ligne de la palette fait d'une action de projet. */
type ProjectActionOp = 'run' | 'stop' | 'restart' | 'open' | 'output' | 'review'

const ACTION_OPS: Record<ProjectActionOp, { label: MessageKey; icon: ReactNode }> = {
  run: { label: 'palette.projectAction.run', icon: <Play size={14} /> },
  stop: { label: 'palette.projectAction.stop', icon: <Square size={14} /> },
  restart: { label: 'palette.projectAction.restart', icon: <RotateCw size={14} /> },
  open: { label: 'palette.projectAction.open', icon: <ExternalLink size={14} /> },
  output: { label: 'palette.projectAction.output', icon: <SquareTerminal size={14} /> },
  review: { label: 'palette.projectAction.review', icon: <ShieldQuestion size={14} /> },
}

const GROUP_LABELS: Record<FamilyId, MessageKey> = {
  resume: 'palette.group.resume',
  actions: 'palette.group.actions',
  projectActions: 'palette.group.projectActions',
  notes: 'palette.group.notes',
  conversations: 'search.section.conversations',
  messages: 'palette.group.messages',
  projects: 'palette.group.projects',
  cards: 'palette.group.cards',
  settings: 'palette.group.settings',
  commands: 'palette.group.commands',
  files: 'palette.group.files',
  content: 'palette.group.content',
  skills: 'palette.group.skills',
  mcp: 'palette.group.mcp',
}

function Row({
  item,
  activeRow,
  onHover,
}: {
  item: Item
  activeRow: boolean
  onHover: () => void
}) {
  return (
    <button
      type="button"
      data-active={activeRow}
      onMouseMove={onHover}
      onClick={item.run}
      className={cx(
        'flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left',
        activeRow ? 'bg-accent-wash text-ink' : 'text-ink-soft',
      )}
    >
      <span className="mt-0.5 shrink-0 text-ink-faint">{item.icon}</span>

      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <span className="min-w-0 truncate text-sm">{item.label}</span>
          {item.meta ? (
            <span className="ml-auto shrink-0 truncate text-meta text-ink-faint">{item.meta}</span>
          ) : null}
        </span>

        {item.excerpt ? (
          <span className="mt-0.5 block truncate text-xs text-ink-faint">{item.excerpt}</span>
        ) : null}
      </span>
    </button>
  )
}

/**
 * La ligne trouvée, ses passages surlignés comme ceux d'un message. Une ligne rognée par
 * le serveur commence par une ellipse, pour qu'on voie qu'il en manque le début.
 */
function MatchLine({ match }: { match: ContentMatchDto }) {
  const parts: { text: string; hit: boolean }[] = []
  let at = 0
  for (const [from, to] of match.ranges) {
    if (from > at) parts.push({ text: match.text.slice(at, from), hit: false })
    parts.push({ text: match.text.slice(from, to), hit: true })
    at = to
  }
  if (at < match.text.length) parts.push({ text: match.text.slice(at), hit: false })
  // L'indentation ne dit rien dans une ligne de résultat, et repousse le passage hors de vue.
  if (parts[0] && !parts[0].hit) parts[0] = { ...parts[0], text: parts[0].text.trimStart() }
  return (
    <span className="font-mono">
      {match.trimmedStart ? '…' : null}
      {parts.map((part, index) =>
        part.hit ? (
          <mark key={index} className="rounded bg-accent/25 px-0.5 font-medium text-ink">
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </span>
  )
}
