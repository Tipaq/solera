/**
 * Les clés du navigateur que plus rien ne lit depuis la refonte tout-cartes (#352) :
 * les réglages d'affichage retirés, le lieu et la limite de la colonne, les vues
 * retenues des pages disparues (`solera.view.*`, sauf le panneau des Actions), les
 * brouillons de cartes et de jalons, et les réglages du prototype. Retirées au
 * démarrage, une fois par chargement : elles ne pèsent rien, mais un navigateur ne
 * doit pas garder indéfiniment ce qu'aucun écran ne relira.
 */
const DEAD_PREFIXES = [
  'solera.display.knowledge',
  'solera.display.schedules',
  'solera.display.searchEntry',
  'solera.display.projectDot',
  'solera.display.projectFocus',
  'solera.display.sessionLimit',
  'solera.cardDraft',
  'solera.cardNoteDraft',
  'solera.milestoneDraft',
  'solera.proto352.',
]

const isDead = (key: string): boolean =>
  DEAD_PREFIXES.some((prefix) => key.startsWith(prefix)) ||
  (key.startsWith('solera.view.') && !key.startsWith('solera.view.panneau-actions'))

export function purgeLegacyStorage(): void {
  for (const area of [() => localStorage, () => sessionStorage]) {
    try {
      const store = area()
      const keys = Array.from({ length: store.length }, (_, index) => store.key(index)).filter((key): key is string => key !== null)
      for (const key of keys) if (isDead(key)) store.removeItem(key)
    } catch {
      // Stockage refusé : il n'y a rien à nettoyer.
    }
  }
}
