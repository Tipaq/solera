import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { EditorSeed } from './action-editor'

/**
 * État du panneau latéral droit, partagé hors de React.
 *
 * Même forme que `sidebar.ts`, et pour la même raison : l'en-tête de la conversation
 * porte le bouton d'ouverture, le panneau vit à côté du fil, et faire descendre
 * l'information par les props traverserait la vue entière pour un booléen.
 */

/**
 * Clé distincte de l'ancienne `solera.panelWidth` : la largeur ne veut plus dire la
 * même chose. Elle réglait une colonne prise au fil, où l'on avait intérêt à être
 * étroit ; elle règle maintenant une feuille posée dessus, qui ne lui coûte rien.
 * Reprendre l'ancienne valeur aurait rouvert le panneau aussi étroit qu'avant.
 */
const WIDTH_KEY = 'solera.sheetWidth'
const DOCKED_WIDTH_KEY = 'solera.panelDockedWidth'
const EXPANDED_KEY = 'solera.panelExpanded'
const TREE_KEY = 'solera.panelTree'
const TREE_WIDTH_KEY = 'solera.treeWidth'

/** En deçà, l'arborescence et l'éditeur ne tiennent plus côte à côte. */
const MIN_WIDTH = 280

/** Ce qui reste du fil derrière le panneau, pour qu'il garde une prise. */
const MIN_THREAD = 160

function maxWidth(): number {
  return Math.max(MIN_WIDTH, window.innerWidth - MIN_THREAD)
}

/**
 * Largeur d'ouverture, faute de préférence enregistrée.
 *
 * Large d'emblée : le panneau se pose au-dessus du fil au lieu de lui prendre sa
 * colonne, donc l'étroitesse ne rend plus rien au fil. Il lui faut la place d'un
 * explorateur et d'un éditeur à côté, sinon l'onglet Fichiers n'a pas de sens.
 */
function defaultWidth(): number {
  return Math.min(1040, Math.round(window.innerWidth * 0.72))
}

/**
 * Ouverture du panneau, **par contexte** et non pour toute l'application.
 *
 * Un seul booléen enregistré faisait rouvrir le panneau partout dès qu'on l'avait
 * ouvert quelque part : passer d'un fil où l'on lit des fichiers à un fil où l'on
 * discute traînait l'explorateur derrière soi.
 *
 * Le brouillon n'a pas de cas particulier ici : sa page ne porte plus de bouton, donc
 * aucune de ses adresses n'entre jamais dans la table.
 *
 * En mémoire et non dans `localStorage` : la table grossirait d'une entrée par
 * conversation visitée, pour un état dont le défaut est de toute façon « fermé ». Au
 * rechargement, tout repart fermé.
 */
const openByScope = new Map<string, boolean>()
let scope: string | null = null
let open = false
let expanded = localStorage.getItem(EXPANDED_KEY) === '1'
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setPanelExpanded(next: boolean): void {
  expanded = next
  localStorage.setItem(EXPANDED_KEY, next ? '1' : '0')
  for (const notify of listeners) notify()
}

/** En deçà, le fil et les changements ne tiennent plus côte à côte. */
const DOCK_MIN_WIDTH = 960

/** La place réelle après la sidebar décide si le fil et les changements tiennent. */
export function usePanelLayout() {
  // Le booléen et non la largeur : l'observateur se déclenche à chaque image d'une
  // animation de la sidebar ou du panneau, et une largeur stockée re-rendait la page
  // entière à chacune. Un booléen inchangé, React l'ignore.
  const [canDock, setCanDock] = useState(false)
  const isExpanded = useSyncExternalStore(subscribe, () => expanded, () => false)
  const containerRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    setCanDock(node.clientWidth >= DOCK_MIN_WIDTH)
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setCanDock(entry.contentRect.width >= DOCK_MIN_WIDTH)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  return { containerRef, canDock, docked: canDock && !isExpanded }
}

export function usePanelOpen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => open,
    () => false,
  )
}

/**
 * Durée de la transition d'ouverture, à tenir en accord avec la classe du panneau.
 *
 * Elle sert aussi à retarder le démontage : sans ce délai, fermer retirerait le
 * panneau du document avant que l'animation ait pu se jouer.
 */
export const PANEL_TRANSITION_MS = 200

/**
 * Présence dans le document d'un élément qui glisse, distincte de son état ouvert : il
 * reste monté le temps de sortir de l'écran, puis disparaît. Le panneau, le tiroir.
 */
export function usePresence(open: boolean): boolean {
  const [mounted, setMounted] = useState(open)

  useEffect(() => {
    if (open) {
      setMounted(true)
      return
    }

    const timer = setTimeout(() => setMounted(false), PANEL_TRANSITION_MS)
    return () => clearTimeout(timer)
  }, [open])

  return mounted
}

/**
 * Présence du panneau dans le document : il tient des terminaux vivants et des requêtes
 * d'arborescence, qu'on ne veut pas garder derrière un panneau fermé.
 */
export function usePanelPresence(): { mounted: boolean; open: boolean } {
  const open = usePanelOpen()
  return { mounted: usePresence(open), open }
}

export function setPanelOpen(next: boolean): void {
  if (next === open) return
  open = next
  // Ouvert sans geste qui désigne un arbre, le panneau montre le dossier de sa page.
  if (next) worktree = null
  if (scope !== null) openByScope.set(scope, next)
  for (const listener of listeners) listener()
}

/**
 * L'arbre que le panneau d'une vue de lieu montre à la place du dossier du projet : un
 * arbre **sans session**, désigné par le geste « Diff » de Travail ou de l'Aperçu
 * (carte #169). Un arbre qui a une session s'ouvre dans elle, par
 * `openPanelOnArrival`.
 *
 * Il ne survit ni à la fermeture du panneau ni au départ de la page : un panneau rouvert
 * autrement, ou ailleurs, montre de nouveau le dossier de sa page.
 */
export interface PanelWorktree {
  id: string
  /** Le nom de l'arbre, pour dire au panneau ce qu'il parcourt. */
  name: string
}

let worktree: PanelWorktree | null = null

export function usePanelWorktree(): PanelWorktree | null {
  return useSyncExternalStore(
    subscribe,
    () => worktree,
    () => null,
  )
}

/**
 * Ouvre l'onglet Git du panneau sur un arbre sans session, ou sur le dossier du projet
 * (`null`) : le geste « Diff » de la racine.
 */
export function openGitPanel(target: PanelWorktree | null): void {
  tab = 'git'
  subAgentId = null
  checkpointKey = null
  setPanelOpen(true)
  // Après l'ouverture, qui oublie l'arbre d'un panneau ouvert sans geste.
  worktree = target
  for (const listener of listeners) listener()
}

/**
 * Désigne le contexte auquel appartient le panneau — l'adresse ouverte au centre.
 *
 * Appelé par la coque à chaque navigation. Le panneau sert une conversation, un board
 * ou une note ; changer de l'un à l'autre change ce qu'il montrerait, donc il se
 * referme, et retrouve son état en revenant.
 */
export function setPanelScope(next: string): void {
  if (next === scope) return
  if (scope !== null) openByScope.set(scope, open)
  scope = next
  const restored = openByScope.get(next) ?? false
  const leftWorktree = worktree !== null
  worktree = null
  if (restored === open && !leftWorktree) return
  open = restored
  for (const listener of listeners) listener()
}

/**
 * Ouvre le panneau d'une page où l'on n'est pas encore arrivé.
 *
 * Pour les raccourcis qui naviguent *et* ouvrent — la tuile « non commités » du tableau
 * de bord mène au board et veut son diff. Ouvrir ici serait défait par l'arrivée, qui
 * rend au panneau l'état de sa nouvelle page : c'est cet état-là qu'on écrit.
 */
export function openPanelOnArrival(path: string, tab?: PanelTab): void {
  openByScope.set(path, true)
  if (tab) setPanelTab(tab)
}

/**
 * Les cinq vues du panneau : Fichiers · Recherche · Git · Terminaux │ Agent.
 *
 * `history` et `mcp` ont disparu le 2026-10-11. L'historique est devenu la section
 * « Ses écritures » de la vue Agent — c'est la même chose vue par fichier plutôt que
 * par tour. Les serveurs MCP sont descendus dans le « + » du composer, où leur liste
 * vivait déjà : une vue et une entrée de menu pour une seule fonction, dont une
 * moitié ne servait qu'à regarder.
 *
 * `web` s'y ajoute le 2026-10-17, et n'apparaît qu'une fois une page ouverte : voir
 * `web-pane.ts`.
 *
 * `project` s'y ajoute le 2026-10-19, à côté d'*Agent* : la carte que la session
 * traite et le projet autour d'elle. Comme *Agent*, il regarde la session, et n'existe
 * donc ni en vue projet ni sur un fil libre, qui n'a pas de board.
 *
 * `actions` s'y ajoute le 2026-10-24, après *Terminaux* : les boutons du projet. Une
 * action se joue dans le dossier de la vue, et une tâche s'ouvre dans un terminal du
 * panneau ; c'est une vue du répertoire, absente d'un fil libre comme les quatre autres.
 */
export type PanelTab = 'files' | 'search' | 'git' | 'terminals' | 'actions' | 'agents' | 'project' | 'web' | 'artifact'

/**
 * Onglet affiché et sous-agent consulté.
 *
 * Ici plutôt que dans le panneau, parce que le fil les pilote : ouvrir un fichier
 * depuis un diff bascule sur les fichiers, et cliquer un sous-agent dans le bandeau doit
 * ouvrir le panneau, choisir l'onglet et désigner lequel, en un seul geste.
 */
let tab: PanelTab = 'files'
let subAgentId: string | null = null

export function usePanelTab(): PanelTab {
  return useSyncExternalStore(
    subscribe,
    () => tab,
    () => 'files' as const,
  )
}

export function setPanelTab(next: PanelTab): void {
  if (next === tab) return
  tab = next
  // Cliquer l'onglet se lit comme « montre-moi les sous-agents », pas « rouvre celui
  // que je consultais » : la sélection ne survit donc pas à un passage par un autre
  // onglet, alors qu'elle survit à un aller-retour dans le fil. Même doctrine pour le
  // tour consulté dans l'onglet Git : revenir sur Git montre le dépôt, pas le tour.
  subAgentId = null
  checkpointKey = null
  for (const listener of listeners) listener()
}

/**
 * Tour dont l'onglet Git montre les changements, désigné depuis le fil.
 *
 * Ici pour la même raison que le sous-agent : le geste part du fil et doit ouvrir le
 * panneau, choisir l'onglet et désigner le tour d'un coup.
 */
let checkpointKey: string | null = null

export function usePanelCheckpoint(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => checkpointKey,
    () => null,
  )
}

/** Montre les changements d'un tour dans l'onglet Git, panneau ouvert. */
export function showCheckpoint(key: string): void {
  setPanelOpen(true)
  tab = 'git'
  subAgentId = null
  checkpointKey = key
  for (const listener of listeners) listener()
}

export function clearCheckpoint(): void {
  if (checkpointKey === null) return
  checkpointKey = null
  for (const listener of listeners) listener()
}

/**
 * Terminal à mettre devant à la prochaine liste qui le contient : une action vient de
 * l'ouvrir, et le panneau des terminaux, qui tient sa sélection, doit la suivre.
 */
let focusedTerminal: string | null = null

export function useFocusedTerminal(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => focusedTerminal,
    () => null,
  )
}

/** Ouvre le panneau sur un terminal donné, depuis n'importe où dans la vue. */
export function showTerminal(id: string): void {
  focusedTerminal = id
  tab = 'terminals'
  setPanelOpen(true)
  for (const listener of listeners) listener()
}

/** Le panneau des terminaux a pris la sélection en compte. */
export function clearFocusedTerminal(): void {
  focusedTerminal = null
}

/** L'appel de spawn du sous-agent consulté, ou null pour la liste. */
export function useSelectedSubAgent(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => subAgentId,
    () => null,
  )
}

/** Ouvre le panneau sur le fil d'un sous-agent, depuis n'importe où dans la vue. */
export function showSubAgent(id: string): void {
  subAgentId = id
  tab = 'agents'
  // Après les deux affectations : `setPanelOpen` prévient les abonnés, qui doivent
  // trouver l'onglet et la sélection déjà en place.
  setPanelOpen(true)
  for (const listener of listeners) listener()
}

/**
 * Revient à la liste. Appelé aussi au changement de conversation : un appel de spawn
 * n'existe que dans son fil, et le garder sélectionné afficherait un fil vide.
 */
export function clearSubAgent(): void {
  if (subAgentId === null) return
  subAgentId = null
  for (const listener of listeners) listener()
}

/**
 * « En faire une action » depuis un autre onglet du panneau (PACT-8, PAG-12) : l'onglet
 * Actions ouvre son éditeur pré-rempli. Il n'est pas forcément monté au moment de la
 * demande — l'onglet Agent est devant — : la graine attend qu'il la prenne, une fois.
 * Une demande plus récente remplace celle qui attendait.
 */
let actionEdit: EditorSeed | null = null
const actionEditListeners = new Set<() => void>()

export function requestActionEdit(seed: EditorSeed): void {
  actionEdit = seed
  setPanelTab('actions')
  setPanelOpen(true)
  for (const listener of actionEditListeners) listener()
}

/** La graine en attente, une seule fois. */
export function takeActionEdit(): EditorSeed | null {
  const seed = actionEdit
  actionEdit = null
  return seed
}

export function onActionEditRequest(listener: () => void): () => void {
  actionEditListeners.add(listener)
  return () => actionEditListeners.delete(listener)
}

/** Côté onglet Actions : prend la graine qui attendait au montage, puis celles qui arrivent. */
export function useActionEditRequest(onSeed: (seed: EditorSeed) => void): void {
  const latest = useRef(onSeed)
  useEffect(() => {
    latest.current = onSeed
  })
  useEffect(() => {
    const take = () => {
      const seed = takeActionEdit()
      if (seed) latest.current(seed)
    }
    take()
    return onActionEditRequest(take)
  }, [])
}

/**
 * Largeur du panneau, publiée en variable CSS.
 *
 * Comme pour la sidebar : un glissement émet un événement par image, et re-rendre
 * l'arborescence à chacun rendrait la poignée pâteuse. `localStorage` n'est écrit
 * qu'au relâchement.
 */
export function setPanelWidth(px: number, persist: boolean): number {
  const width = Math.round(Math.min(maxWidth(), Math.max(MIN_WIDTH, px)))
  document.documentElement.style.setProperty('--panel-width', `${width}px`)
  if (persist) localStorage.setItem(WIDTH_KEY, String(width))
  return width
}

export function restorePanelWidth(): void {
  const stored = Number(localStorage.getItem(WIDTH_KEY))
  setPanelWidth(Number.isFinite(stored) && stored > 0 ? stored : defaultWidth(), false)
  const docked = Number(localStorage.getItem(DOCKED_WIDTH_KEY))
  if (Number.isFinite(docked) && docked > 0) setDockedPanelWidth(docked, false)
}

export function setDockedPanelWidth(px: number, persist: boolean): number {
  const width = Math.round(Math.max(320, Math.min(window.innerWidth - 416, px)))
  document.documentElement.style.setProperty('--panel-docked-width', `${width}px`)
  if (persist) localStorage.setItem(DOCKED_WIDTH_KEY, String(width))
  return width
}

/**
 * Colonne de l'arborescence, dans l'onglet Fichiers.
 *
 * Un réglage et non un onglet : l'arbre et l'éditeur sont la même vue, et la replier
 * rend sa largeur à l'éditeur sans changer de contexte. Sur un panneau étroit, la
 * colonne passe par-dessus l'éditeur et se referme dès qu'un fichier est choisi.
 */
let treeOpen = localStorage.getItem(TREE_KEY) !== '0'

export function usePanelTree(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => treeOpen,
    () => true,
  )
}

/**
 * `persist` à faux pour la fermeture automatique d'un panneau étroit : c'est la place
 * disponible qui l'impose, pas un choix, et l'enregistrer laisserait l'arborescence
 * repliée au retour sur un écran large.
 */
export function setPanelTree(next: boolean, persist = true): void {
  if (next === treeOpen) return
  treeOpen = next
  if (persist) localStorage.setItem(TREE_KEY, next ? '1' : '0')
  for (const listener of listeners) listener()
}

/** En deçà, il ne reste plus de place pour un nom de fichier à côté de son icône. */
const MIN_TREE_WIDTH = 150

/** Ce qui reste à l'éditeur : moins, et une ligne de code ne se lit plus. */
const MIN_EDITOR_WIDTH = 220

/** Largeur d'origine de la colonne, celle qu'elle avait avant d'être réglable. */
const DEFAULT_TREE_WIDTH = 240

/**
 * Part maximale du cadre que la colonne peut prendre.
 *
 * À tenir en accord avec le `min(var(--tree-width,15rem),60%)` de `FilesPane`. Les deux
 * bornes doivent dire la même chose : la classe CSS protège l'éditeur quand le panneau
 * a été rétréci après coup, celle-ci empêche d'enregistrer une largeur plus grande que
 * ce qui est affiché, qui ferait sauter la colonne au prochain élargissement.
 */
const MAX_TREE_SHARE = 0.6

/**
 * Largeur de la colonne de l'arborescence, publiée en variable CSS.
 *
 * `available` est la largeur du cadre qui porte la colonne et l'éditeur, et non celle
 * de la fenêtre : le panneau qui les contient se redimensionne lui-même, donc la place
 * à partager n'est connue que de lui.
 */
export function setTreeWidth(px: number, available: number, persist: boolean): number {
  const max = Math.max(
    MIN_TREE_WIDTH,
    Math.min(available * MAX_TREE_SHARE, available - MIN_EDITOR_WIDTH),
  )
  const width = Math.round(Math.min(max, Math.max(MIN_TREE_WIDTH, px)))
  document.documentElement.style.setProperty('--tree-width', `${width}px`)
  if (persist) localStorage.setItem(TREE_WIDTH_KEY, String(width))
  return width
}

export function restoreTreeWidth(): void {
  const stored = Number(localStorage.getItem(TREE_WIDTH_KEY))
  const width = Number.isFinite(stored) && stored > 0 ? stored : DEFAULT_TREE_WIDTH
  // Sans borne haute, contrairement au glissement : la place disponible est celle du
  // panneau, qui n'est pas encore posé. C'est la classe CSS de la colonne qui empêche
  // une largeur enregistrée au large d'écraser l'éditeur sur un panneau étroit.
  document.documentElement.style.setProperty(
    '--tree-width',
    `${Math.max(MIN_TREE_WIDTH, width)}px`,
  )
}
