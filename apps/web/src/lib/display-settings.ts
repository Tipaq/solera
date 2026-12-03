import { parseSessionLimit, type SessionLimit } from './sidebar-budget'
import { createStoredRecord, createStoredStore, flag } from './storage'

/**
 * Ce que la colonne de gauche montre : les lieux décrochables, et trois détails.
 *
 * Un magasin local plutôt qu'un réglage de compte, comme l'apparence : c'est une
 * préférence d'écran, et celui qui travaille sur deux postes n'a pas la même place sur
 * les deux. Rien ne se perd en le retirant — tout ce qui quitte la colonne reste
 * joignable par la palette, et c'est la règle écrite en tête de la section *Affichage*.
 *
 * *Fils* et *Projets* n'y sont pas : ils ne se décrochent pas. Un lieu qu'on peut
 * retirer suppose un autre chemin pour y revenir, et ces deux-là sont justement ce vers
 * quoi la palette renvoie.
 */

export type DisplayKey =
  | 'knowledge'
  | 'schedules'
  | 'skills'
  | 'services'
  | 'activity'
  | 'sessionAge'
  | 'projectDot'

/**
 * Tout est allumé au départ : un réglage d'affichage se découvre en retirant ce qu'on
 * ne veut pas, pas en devinant ce qui manque.
 */
const KEYS: Record<DisplayKey, string> = {
  knowledge: 'solera.display.knowledge',
  schedules: 'solera.display.schedules',
  skills: 'solera.display.skills',
  services: 'solera.display.services',
  activity: 'solera.display.activity',
  sessionAge: 'solera.display.sessionAge',
  projectDot: 'solera.display.projectDot',
}

const display = createStoredRecord<DisplayKey, boolean>({
  keys: KEYS,
  // Seul un « 0 » explicite éteint : une valeur absente vaut allumé, et une valeur
  // abîmée ne doit pas faire disparaître un lieu sans que personne l'ait demandé.
  read: flag.read(true),
  // Le défaut ne laisse rien derrière lui : revenir à l'état d'origine doit rendre le
  // stockage à ce qu'il était, sinon un défaut changé plus tard ne s'appliquerait pas.
  write: (value) => (value ? null : flag.write(value)),
})

export const currentDisplay = display.get
export const setDisplay = (name: DisplayKey, value: boolean): void => display.set({ [name]: value })
export const useDisplaySettings = display.use

// --- Le mode « un seul projet » de la zone basse (#51) ------------------------------

/**
 * Ce que montre la zone basse du lieu *Projets* : l'arbre de tous les projets
 * (`undefined`), ou un seul — un projet par son identifiant, ou les fils libres (`null`).
 *
 * Une clé de plus, et du même magasin local que les autres pour la même raison : la place
 * n'est pas la même d'un poste à l'autre, et l'arbre tient mal à trente projets là où le
 * sélecteur coûte trop cher à trois. Le choix vaut le projet lui-même, qui change souvent
 * — c'est ce qui fait que la colonne s'en souvient en revenant.
 *
 * Le repli des projets de l'arbre (`collapsedProjects`, réglage de compte) n'est pas
 * touché : on retrouve ses replis en revenant à l'arbre.
 */
export type ProjectFocus = string | null | undefined

/** Ce que vaut « Sans projet » dans le stockage, qui ne garde que des chaînes. */
const FREE = '-'

const focus = createStoredStore<ProjectFocus>({
  key: 'solera.display.projectFocus',
  read: (raw) => (raw === null || raw === '' ? undefined : raw === FREE ? null : raw),
  write: (value) => (value === undefined ? null : value === null ? FREE : value),
})

export const currentProjectFocus = focus.get
export const setProjectFocus = (value: ProjectFocus): void => focus.set(value)
export const useProjectFocus = focus.use

// --- « Sessions dans la sidebar » (SID-6) --------------------------------------------

/**
 * Combien de sessions chaque liste de la colonne montre : ajusté à la hauteur (défaut)
 * ou 10 / 20 / 50. Du même magasin local que le reste, pour la même raison : la hauteur
 * d'écran n'est pas la même d'un poste à l'autre. Le défaut ne laisse rien derrière lui.
 */
const sessionLimit = createStoredStore<SessionLimit>({
  key: 'solera.display.sessionLimit',
  read: parseSessionLimit,
  write: (value) => (value === 'fit' ? null : String(value)),
})

export const currentSessionLimit = sessionLimit.get
export const setSessionLimit = (value: SessionLimit): void => sessionLimit.set(value)
export const useSessionLimit = sessionLimit.use
