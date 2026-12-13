import { createStoredRecord, flag } from './storage'

/**
 * Ce que la colonne de gauche montre : deux entrées du menu du compte, et trois détails.
 *
 * Un magasin local plutôt qu'un réglage de compte, comme l'apparence : c'est une
 * préférence d'écran, et celui qui travaille sur deux postes n'a pas la même place sur
 * les deux. Rien ne se perd en le retirant — tout ce qui quitte la colonne reste
 * joignable par la palette, et c'est la règle écrite en tête de la section *Affichage*.
 */

export type DisplayKey =
  | 'skills'
  | 'services'
  | 'activity'
  | 'sessionAge'
  | 'projectDot'

/**
 * Tout est allumé au départ : un réglage d'affichage se découvre en retirant ce qu'on ne
 * veut pas, pas en devinant ce qui manque.
 */
const KEYS: Record<DisplayKey, string> = {
  skills: 'solera.display.skills',
  services: 'solera.display.services',
  activity: 'solera.display.activity',
  sessionAge: 'solera.display.sessionAge',
  projectDot: 'solera.display.projectDot',
}

const display = createStoredRecord<DisplayKey, boolean>({
  keys: KEYS,
  // Seule la valeur contraire au défaut, écrite en toutes lettres, compte : une valeur
  // absente vaut le défaut, et une valeur abîmée ne doit pas faire disparaître un lieu
  // sans que personne l'ait demandé.
  read: (raw) => flag.read(true)(raw),
  // Le défaut ne laisse rien derrière lui : revenir à l'état d'origine doit rendre le
  // stockage à ce qu'il était, sinon un défaut changé plus tard ne s'appliquerait pas.
  write: (value) => (value ? null : flag.write(value)),
})

export const setDisplay = (name: DisplayKey, value: boolean): void => display.set({ [name]: value })
export const useDisplaySettings = display.use
