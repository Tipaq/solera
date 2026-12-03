import { createStoredStore, oneOf } from './storage'

/**
 * La vue ouverte du panneau en contexte *Savoir*.
 *
 * Un magasin à part de `panel.ts`, qui tient l'ouverture et la géométrie : celles-ci
 * sont les mêmes partout, la **vue** ne l'est pas. Les quatre vues du Savoir n'ont
 * aucune des cinq du Travail, et partager la clé ferait retomber sur *Fichiers* en
 * ouvrant une note, ou sur *Liens* en ouvrant un dépôt.
 *
 * L'ordre est celui du dessin, et il est symétrique du Travail : les vues du
 * **contexte** d'abord, puis *Agent* après un trait.
 */

export const VAULT_PANEL_TABS = ['notes', 'rapprochements', 'links', 'history'] as const
export type VaultPanelTab = (typeof VAULT_PANEL_TABS)[number]

const tab = createStoredStore<VaultPanelTab>({
  key: 'solera.vaultPanelTab',
  read: oneOf(VAULT_PANEL_TABS, 'notes'),
})

export const useVaultPanelTab = tab.use
export const setVaultPanelTab = (next: VaultPanelTab): void => tab.set(next)
