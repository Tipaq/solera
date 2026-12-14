/**
 * Le bouton qui ferme le panneau.
 *
 * Depuis que le panneau n'a plus d'en-tête, c'est celui de la bande du haut qui le
 * ferme — sauf quand il recouvre l'écran, où il porte sa propre croix. Les deux ont
 * le même nom, et c'est voulu : c'est le même geste. Celui du panneau l'emporte quand
 * il existe, parce que c'est celui qu'on a sous les yeux à ce moment-là.
 *
 * Rendu après comptage plutôt que par `.or()` : une union se résout dans l'ordre du
 * document, et la bande vient avant le panneau.
 */
export async function closePanelButton(page) {
  const name = { name: 'Fermer le panneau', exact: true }
  // `[data-panel]` et non le rôle `dialog` : le panneau n'est une boîte de dialogue
  // que lorsqu'il recouvre l'écran, et il porte sa croix bien avant ça.
  const inPanel = page.locator('[data-panel="workspace"]').getByRole('button', name)
  if ((await inPanel.count()) > 0) return inPanel.first()
  return page.getByRole('button', name).first()
}

/** La page du projet, sur son onglet Cartes : celle d'où les suites appellent son panneau. */
export const projectPageUrl = (base, project) => `${base}/cartes/${project.id}`

/**
 * Ouvre le panneau à portée projet, sur la page du projet (#352). Il n'a pas de bouton :
 * il est « appelé », ici par le geste de la palette. Il charge la page, sauf avec
 * `{ inPlace: true }` : on rouvre alors le panneau sans la quitter, et il retrouve son
 * état comme le rouvrait le bouton.
 */
export async function openProjectPanel(page, base, project, { inPlace = false } = {}) {
  if (!inPlace) await page.goto(projectPageUrl(base, project))
  // La recherche de l'onglet Cartes dit que l'application est montée, et le raccourci écouté.
  await page.getByRole('textbox', { name: 'Chercher, #numéro…', exact: true }).waitFor()
  await page.keyboard.press('Control+k')
  const palette = page.getByRole('dialog', { name: 'Rechercher', exact: true })
  await palette.getByRole('textbox').fill('panneau du projet')
  await palette.getByRole('button', { name: /Ouvrir le panneau du projet/ }).click()
  await palette.waitFor({ state: 'detached' })
  const panel = page.locator('[data-panel="workspace"]')
  await panel.waitFor()
  return panel
}
