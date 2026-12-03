import { useSyncExternalStore } from 'react'
import { storage } from './storage'

/**
 * Réglages fins du thème, appliqués sur `<html>` pour que toute l'application suive.
 *
 * `hue` est partagée avec la couleur d'accent, `tint` multiplie la chroma des surfaces
 * sans toucher aux accents, `lift` décale leur luminosité sans toucher au texte.
 */

export interface AppearanceSetting {
  key: string
  property: string
  fallback: number
  min: number
  max: number
  step: number
}

export const APPEARANCE_SETTINGS = {
  hue: { key: 'solera.hue', property: '--sg-hue', fallback: 275, min: 0, max: 360, step: 1 },
  tint: { key: 'solera.tint', property: '--sg-tint', fallback: 1, min: 0, max: 2.5, step: 0.05 },
  // Bornes volontairement étroites : au-delà, les surfaces rejoignent le texte et le
  // contraste s'effondre au lieu de simplement s'éclaircir.
  lift: { key: 'solera.lift', property: '--sg-lift', fallback: 0, min: -0.06, max: 0.12, step: 0.005 },

  /*
   * Confort de lecture du fil. Ces trois-là ne touchent qu'au texte des messages, pas
   * à l'interface : agrandir la conversation ne doit pas déplacer la barre latérale.
   * La largeur, au-dessus, ne déplace pas davantage : elle ne déborde jamais du fil.
   *
   * `readingSoftness` mélange l'encre vers sa nuance atténuée plutôt que de baisser une
   * opacité : un texte translucide laisse passer le fond, et le rendu change selon ce
   * qu'il y a derrière. Plafonné à 0,6, au-delà le texte cesse d'être lisible plutôt
   * que de devenir doux.
   */
  /*
   * Largeur maximale du fil, en pixels, et de tout ce qui s'aligne sur lui : la barre de
   * saisie, sa rangée d'état, le brouillon. Une seule limite, pour qu'ils restent
   * alignés. Par défaut celle d'avant le réglage ; au-delà de l'espace disponible, la
   * colonne s'arrête à son bord, d'où le seul plancher.
   */
  conversationWidth: {
    key: 'solera.conversationWidth',
    property: '--sg-conversation-width',
    fallback: 768,
    min: 768,
    max: 1600,
    step: 32,
  },
  readingSize: {
    key: 'solera.readingSize',
    property: '--sg-read-size',
    fallback: 0.9375,
    min: 0.8125,
    max: 1.25,
    step: 0.0625,
  },
  readingLeading: {
    key: 'solera.readingLeading',
    property: '--sg-read-leading',
    fallback: 1.65,
    min: 1.4,
    max: 2.1,
    step: 0.05,
  },
  readingSoftness: {
    key: 'solera.readingSoftness',
    property: '--sg-read-softness',
    fallback: 0,
    min: 0,
    max: 0.6,
    step: 0.05,
  },

  /*
   * Écart visuel entre une question et la réponse qui la suit. Il dose la teinte
   * d'accent posée sur la bulle utilisateur : à zéro elle retrouve la surface neutre
   * d'origine, au maximum elle se lit comme un bloc coloré. L'alignement et la largeur
   * ne bougent pas, eux distinguent déjà les deux rôles sans réglage.
   */
  messageContrast: {
    key: 'solera.messageContrast',
    property: '--sg-message-contrast',
    fallback: 0.45,
    min: 0,
    max: 1,
    step: 0.05,
  },
} satisfies Record<string, AppearanceSetting>

export type AppearanceKey = keyof typeof APPEARANCE_SETTINGS

function read({ key, fallback }: AppearanceSetting): number {
  const raw = storage.local.get(key)
  if (raw === null) return fallback
  const parsed = Number(raw)
  // `lift` accepte le zéro et les valeurs négatives : ne filtrer que sur la finitude.
  return Number.isFinite(parsed) ? parsed : fallback
}

/*
 * Hors de React : la synchronisation avec le compte réécrit ces valeurs au chargement,
 * et chaque écran qui les affiche doit suivre sans être remonté.
 */
let values = Object.fromEntries(
  Object.entries(APPEARANCE_SETTINGS).map(([name, setting]) => [name, read(setting)]),
) as Record<AppearanceKey, number>
const listeners = new Set<() => void>()

export function currentAppearance(): Record<AppearanceKey, number> {
  return values
}

export function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * Pose des valeurs, et retire celles qui reviennent au défaut : un réglage jamais
 * touché ne doit rien laisser dans `localStorage` ni sur `<html>`.
 */
export function applyAppearance(next: Partial<Record<AppearanceKey, number>>): void {
  const root = document.documentElement
  const merged = { ...values }
  for (const [name, value] of Object.entries(next) as [AppearanceKey, number][]) {
    const setting = APPEARANCE_SETTINGS[name]
    merged[name] = value
    if (value === setting.fallback) {
      root.style.removeProperty(setting.property)
      storage.local.set(setting.key, null)
    } else {
      root.style.setProperty(setting.property, String(value))
      storage.local.set(setting.key, String(value))
    }
  }
  values = merged
  for (const listener of listeners) listener()
}

const setAppearance = (name: AppearanceKey, value: number) => applyAppearance({ [name]: value })

/**
 * Remise à zéro, bornée aux réglages qu'on a sous les yeux : le bouton posé sous les
 * curseurs de typographie ne doit pas emporter la teinte choisie ailleurs.
 */
function resetAppearance(names?: AppearanceKey[]): void {
  const targets = names ?? (Object.keys(APPEARANCE_SETTINGS) as AppearanceKey[])
  applyAppearance(Object.fromEntries(targets.map((name) => [name, APPEARANCE_SETTINGS[name].fallback])))
}

export function useAppearance() {
  const current = useSyncExternalStore(subscribeAppearance, currentAppearance)
  return { values: current, set: setAppearance, reset: resetAppearance }
}

/** Couleur résolue d'un token, pour afficher les valeurs réelles à l'écran. */
export function resolveToken(token: string): string {
  const probe = document.createElement('span')
  probe.style.color = `var(${token})`
  probe.style.display = 'none'
  document.body.appendChild(probe)
  const value = getComputedStyle(probe).color
  probe.remove()
  return value
}
