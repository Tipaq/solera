/**
 * Les clés du navigateur que plus rien ne lit depuis la refonte tout-cartes (#352) :
 * les réglages d'affichage retirés, le focus et la limite de la colonne, les vues
 * retenues des pages disparues, les brouillons de cartes et de jalons, et les réglages
 * du prototype. Retirées au démarrage : elles ne pèsent rien, mais un navigateur ne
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

/**
 * Les portées de `viewStorageKey` des pages disparues. Une liste des mortes, et non des
 * vivantes : une vue ajoutée plus tard ne doit pas être effacée faute d'y être inscrite.
 */
const DEAD_VIEW_SCOPES = [
  'jalons',
  'planifiees-v2',
  'planifiees-v2-groupe',
  'portefeuille-jalons',
  'portefeuille.actions',
  'portefeuille.tableau',
  'portefeuille.tableau.couloirs',
  'portfolio-travail',
  'portfolio-travail.filtres',
  'portfolio-travail.fusionnes',
  'sessions',
  'tableau',
  'tableau.affichage',
  'travail',
  'travail.affichage',
  'travail.filtres',
]

/** Vrai pour une clé que plus rien ne lit ; une vue se retient seule ou par projet. */
export function isLegacyKey(key: string): boolean {
  if (DEAD_PREFIXES.some((prefix) => key.startsWith(prefix))) return true
  return DEAD_VIEW_SCOPES.some((scope) => key === `solera.view.${scope}` || key.startsWith(`solera.view.${scope}.`))
}

export function purgeLegacyStorage(): void {
  for (const area of [() => localStorage, () => sessionStorage]) {
    try {
      const store = area()
      const keys = Array.from({ length: store.length }, (_, index) => store.key(index)).filter((key): key is string => key !== null)
      for (const key of keys) if (isLegacyKey(key)) store.removeItem(key)
    } catch {
      // Stockage refusé : il n'y a rien à nettoyer.
    }
  }
}
