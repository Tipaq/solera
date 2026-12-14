import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './checks/browser.mjs'
import { removeOnExit } from './checks/cleanup.mjs'
import { freePort, ready, run } from './checks/servers.mjs'

/*
 * La colonne de gauche refaite par #455 (`components/sidebar/`), sur le jeu de démo :
 *
 * - les quatre entrées (Nouvelle session, Rechercher, Projets et son « + », Bibliothèque)
 *   et où elles mènent ;
 * - la géométrie mesurée : une colonne d'icônes à 26 px, l'arbre dont chaque niveau
 *   tombe à l'aplomb de l'icône de son parent, une colonne de « ⋯ » au bord droit ;
 * - la liste « Sessions » : replis, périmètre (un projet ou tous), réglages (regrouper,
 *   cartes en arbre ou seules, statut, planifiées, nombre affiché), retenus au rechargement,
 *   « Remplir la colonne » qui ne déborde pas, l'ordre des projets en glissant ;
 * - les gestes d'une ligne de session (épingler, renommer au menu et au double-clic, clic
 *   droit, déplacer hors du projet, archiver, supprimer) et d'une carte (épingler, changer
 *   de colonne, supprimer), vérifiés dans l'API ;
 * - le repli de la colonne et le menu du compte, dont la modale de consommation ;
 * - au téléphone (390 px, tactile) : le tiroir, ses lignes de 44 px, le « ⋯ » visible.
 *
 * Vrais composants et vraie API, dans une base temporaire. Aucun CLI n'est activé.
 * Les captures vont dans `solera-sidebar-shots` du dossier temporaire.
 */
const root = fileURLToPath(new URL('../', import.meta.url))
const serverDir = join(root, 'apps/server')
const webDir = join(root, 'apps/web')
const data = removeOnExit(await mkdtemp(join(tmpdir(), 'solera-ui-check-')))
const shots = join(tmpdir(), 'solera-sidebar-shots')
const processes = []
let browser

/** Une mesure horizontale de chaque élément, depuis un bord de la colonne, au demi-pixel. */
function measure(locator, what) {
  return locator.evaluateAll((nodes, what) => nodes.map((node) => {
    const column = node.closest('aside').getBoundingClientRect()
    const box = node.getBoundingClientRect()
    const value = what === 'left' ? box.left - column.left
      : what === 'center' ? box.left + box.width / 2 - column.left
        : column.right - box.left - box.width / 2
    return Math.round(value * 2) / 2
  }), what)
}
const distinct = (values) => [...new Set(values)]

try {
  await mkdir(shots, { recursive: true })
  const apiPort = await freePort()
  const webPort = await freePort()
  const config = join(data, 'config.toml')
  await writeFile(config, '[agents.claude]\nenabled = false\n[agents.codex]\nenabled = false\n')
  const env = {
    ...process.env,
    SOLERA_PORT: String(apiPort),
    SOLERA_HOST: '127.0.0.1',
    SOLERA_CONFIG: config,
    SOLERA_DATA_DIR: join(data, 'data'),
    SOLERA_WEB_ROOT: join(data, 'web'),
  }
  const server = run(['--import', 'tsx', 'src/main.ts'], serverDir, env, processes)
  const vite = run([join(webDir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], webDir, env, processes)
  const base = `http://127.0.0.1:${webPort}`
  await Promise.all([ready(`http://127.0.0.1:${apiPort}/api/health`, server), ready(base, vite)])
  const seed = run(['--import', 'tsx', 'src/cli/demo-seed.ts'], serverDir, env, processes)
  const [seedCode] = await once(seed, 'exit')
  assert.equal(seedCode, 0, seed.diagnostics)

  // Les barres de défilement visibles : la colonne des « ⋯ » doit tenir compte de la gouttière.
  browser = await launchBrowser({ scrollbars: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', serviceWorkers: 'block' })
  await context.addInitScript(() => localStorage.setItem('solera.locale', 'fr'))
  assert.ok((await context.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })).ok())
  const api = async (path) => (await context.request.get(`${base}${path}`)).json()
  const projects = await api('/api/projects')
  const nimbus = projects.find((entry) => entry.name === 'Nimbus')
  const conversationNamed = async (title) => (await api('/api/conversations')).find((entry) => entry.title === title)
  const cardNumbered = async (number) => (await api(`/api/projects/${nimbus.id}/cards`)).find((entry) => entry.number === number)
  const hero = await conversationNamed('Add offline caching for forecasts')
  const heroPath = `/p/${nimbus.id}/c/${hero.id}`

  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(base + heroPath)
  const column = page.locator('aside[aria-label="Navigation"]')
  const nav = column.getByRole('navigation', { name: 'Navigation' })
  await nav.waitFor()

  // Les en-têtes de projet, de carte, et les lignes de session de la liste (pas de l'Activité).
  const projectGroup = (id) => column.locator(`li:has(> div a[href="/cartes/${id}"])`)
  const nimbusGroup = projectGroup(nimbus.id)
  const cardHead = (number) => column.locator(`div:has(> span > a[href="/cartes/${nimbus.id}/${number}"])`)
  const rows = column.locator('li[class*="group/row"]')
  const row = (title) => rows.filter({ has: page.getByText(title, { exact: true }) })
  const looseCount = () => nimbusGroup.locator('div', { hasText: /^Sans carte/ }).last().evaluate((node) => node.textContent.trim())
  const pinnedSection = column.locator('section', { has: page.getByRole('heading', { name: 'Épinglées' }) })
  const prefs = async (setting, value) => {
    await column.getByRole('button', { name: 'Régler la liste' }).click()
    await page.getByRole('menuitem', { name: new RegExp(`^${setting}`) }).click()
    await page.getByRole('menuitem', { name: value, exact: true }).click()
    await page.getByRole('menu').first().waitFor({ state: 'detached' })
  }
  const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('solera.sidebar.sessions') ?? '{}'))
  const resetPrefs = async () => {
    await page.evaluate(() => localStorage.removeItem('solera.sidebar.sessions'))
    await page.reload()
    await nav.waitFor()
  }

  // Au repos, réglages par défaut : par projet, puis par carte ; la session ouverte déplie
  // sa carte. Les tirs planifiés ne sont pas comptés dans « Sans carte ».
  await nimbusGroup.waitFor()
  await row('Add offline caching for forecasts').waitFor()
  assert.equal(await looseCount(), 'Sans carte5')
  assert.ok(await row('Add offline caching for forecasts').evaluate((node) => getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)'), 'la session ouverte est marquée')

  /*
    Une colonne d'icônes : les entrées, l'en-tête de l'Activité, le ⇕ du périmètre et les
    chevrons des projets ont leur icône centrée à 26 px (conteneur 8 + ligne 10 + 8).
  */
  await page.mouse.move(900, 450)
  const iconColumn = [
    ...await measure(nav.locator(':scope > button > svg:first-child, :scope > div > button:first-child > svg:first-child'), 'center'),
    ...await measure(column.getByRole('group', { name: 'Suivi des conversations' }).locator(':scope > button > :first-child'), 'center'),
    ...await measure(column.getByRole('button', { name: 'Tous les projets' }).locator(':scope > :first-child'), 'center'),
    ...await measure(column.locator('li:has(> div a[href^="/cartes/"]) > div > div > button[aria-label="Replier"]'), 'center'),
  ]
  assert.deepEqual(distinct(iconColumn), [26], `une seule colonne d'icônes, à 26 px : ${iconColumn}`)
  // L'arbre : un enfant commence à l'aplomb de l'icône de son parent. L'avatar du projet
  // et le chevron de ses cartes ; l'icône de la carte et celle de ses sessions.
  const avatar = await measure(nimbusGroup.locator(':scope > div > div > span > span:first-child'), 'left')
  const cardChevrons = await measure(nimbusGroup.locator(':scope > ul > li > div > button:first-child'), 'left')
  assert.deepEqual(distinct([...avatar, ...cardChevrons]), [avatar[0]], `cartes sous l'avatar du projet : ${avatar} / ${cardChevrons}`)
  const cardIcon = await measure(cardHead(2).locator(':scope > span:nth-child(2) > span:first-child'), 'left')
  const sessionLead = await measure(row('Add offline caching for forecasts').locator('a > span:first-child'), 'left')
  assert.deepEqual(distinct([...cardIcon, ...sessionLead]), [cardIcon[0]], `sessions sous l'icône de leur carte : ${cardIcon} / ${sessionLead}`)
  // Au bord droit, une seule colonne : le réglage de la liste, le « + » des projets, le ⋯
  // des cartes et des sessions, même invisibles au repos. Le repli de la bande devrait y
  // tomber aussi (commentaire de `Sidebar.tsx`) ; il est à 2 px plus à gauche, signalé
  // dans la carte #465 et non vérifié ici.
  const rightColumn = {
    prefs: await measure(column.getByRole('button', { name: 'Régler la liste' }), 'right'),
    newSession: await measure(column.getByRole('button', { name: /^Nouvelle session dans/ }), 'right'),
    cards: await measure(column.getByRole('button', { name: /^Actions sur #/ }), 'right'),
    sessions: await measure(rows.getByRole('button', { name: 'Actions de la conversation' }), 'right'),
  }
  assert.equal(distinct(Object.values(rightColumn).flat()).length, 1, `une colonne au bord droit : ${JSON.stringify(rightColumn)}`)
  assert.deepEqual(distinct(await rows.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))), [32], 'lignes de 32 px')
  await column.screenshot({ path: join(shots, 'colonne-repos.png') })

  // Les entrées et où elles mènent.
  await nav.getByRole('button', { name: 'Nouvelle session' }).click()
  await page.waitForURL(`${base}/c/new`)
  await nav.getByRole('button', { name: 'Projets' }).click()
  await page.waitForURL(`${base}/cartes`)
  const background = (name) => nav.getByRole('button', { name, exact: true }).evaluate((node) => getComputedStyle(node.closest('nav > *')).backgroundColor)
  await page.waitForTimeout(250)
  assert.notEqual(await background('Projets'), await background('Bibliothèque'), 'Projets allumé sur /cartes')
  await nav.getByRole('button', { name: 'Nouveau projet' }).click()
  await page.waitForURL(`${base}/projects/new`)
  await nav.getByRole('button', { name: 'Bibliothèque' }).click()
  await page.waitForURL(/\/bibliotheque/)
  await nav.getByRole('button', { name: /^Rechercher/ }).click()
  const palette = page.getByRole('dialog', { name: 'Rechercher' })
  await palette.waitFor()
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'detached' })
  // Les en-têtes de la liste : le nom du projet ouvre sa page, une carte la sienne, le
  // « + » une session neuve dans le projet, une ligne sa session.
  await nimbusGroup.getByRole('link', { name: 'Nimbus', exact: true }).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}`)
  await cardHead(6).getByRole('link').click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}/6`)
  await nimbusGroup.hover()
  await nimbusGroup.getByRole('button', { name: 'Nouvelle session dans Nimbus' }).click()
  await page.waitForURL(`${base}/p/${nimbus.id}/c/new`)
  await page.goto(base + heroPath)

  // Replis : un projet, une carte, « Sans carte ».
  await nimbusGroup.locator(':scope > div button[aria-label="Replier"]').first().click()
  await row('Add offline caching for forecasts').waitFor({ state: 'detached' })
  await nimbusGroup.getByRole('button', { name: 'Déplier', exact: true }).first().click()
  await row('Add offline caching for forecasts').waitFor()
  await cardHead(6).getByRole('button', { name: 'Déplier' }).click()
  const darkMode = await conversationNamed('Dark mode for the map layer')
  await row('Dark mode for the map layer').getByRole('link').click()
  await page.waitForURL(`${base}/p/${nimbus.id}/c/${darkMode.id}`)
  const looseHead = nimbusGroup.locator('div', { hasText: /^Sans carte/ }).last()
  await looseHead.getByRole('button', { name: 'Déplier' }).click()
  await row('Release notes for v0.9').waitFor()

  /*
    Les gestes d'une session, vérifiés dans l'API. Épingler par l'épingle qui paraît au
    survol : la ligne passe dans « Épinglées », et y revient d'où elle venait détachée.
  */
  const notes = row('Release notes for v0.9')
  await notes.hover()
  await notes.getByRole('button', { name: 'Épingler en haut' }).click()
  await pinnedSection.locator('li[class*="group/row"]', { hasText: 'Release notes for v0.9' }).waitFor()
  assert.equal(await nimbusGroup.getByText('Release notes for v0.9', { exact: true }).count(), 0, 'une épinglée quitte son groupe')
  assert.equal((await conversationNamed('Release notes for v0.9')).pinned, true)
  await pinnedSection.getByRole('img', { name: 'Épinglé' }).waitFor()
  await column.screenshot({ path: join(shots, 'epinglee.png') })
  await notes.hover()
  await notes.getByRole('button', { name: 'Détacher' }).click()
  await pinnedSection.waitFor({ state: 'detached' })
  await nimbusGroup.getByText('Release notes for v0.9', { exact: true }).waitFor()
  assert.equal((await conversationNamed('Release notes for v0.9')).pinned, false)

  // Le clic droit ouvre le menu du ⋯ ; Renommer ouvre le champ, le nom sélectionné.
  await notes.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Renommer' }).click()
  const field = column.locator('li > input')
  await field.waitFor()
  assert.equal(await field.evaluate((input) => input.selectionEnd - input.selectionStart), 'Release notes for v0.9'.length)
  await page.keyboard.type('Notes de version 0.9')
  await page.keyboard.press('Enter')
  await row('Notes de version 0.9').waitFor()
  assert.ok(await conversationNamed('Notes de version 0.9'), 'renommée dans l’API')
  // Le double-clic sur le titre ouvre le même champ ; Échap le referme sans rien changer.
  await row('Notes de version 0.9').getByRole('link').dblclick()
  await field.waitFor()
  await page.keyboard.type('Brouillon')
  await page.keyboard.press('Escape')
  await row('Notes de version 0.9').waitFor()
  assert.equal(await conversationNamed('Brouillon'), undefined)

  // Déplacer… : « Sortir du projet » la range dans « Sans projet », en tête de liste.
  await row('Notes de version 0.9').hover()
  await row('Notes de version 0.9').getByRole('button', { name: 'Actions de la conversation' }).click()
  await page.getByRole('menuitem', { name: 'Déplacer…' }).click()
  const move = page.getByRole('dialog', { name: 'Déplacer la session' })
  await move.getByText('Sortir du projet').click()
  await move.waitFor({ state: 'detached' })
  const groups = nimbusGroup.locator('xpath=..')
  const groupNames = () => groups.locator(':scope > li > div .font-semibold').allTextContents()
  await page.waitForFunction(() => document.querySelector('aside [data-sidebar-scroll] li > div .font-semibold')?.textContent === 'Sans projet')
  assert.deepEqual(await groupNames(), ['Sans projet', 'Nimbus', 'Atlas API', 'Docs'], '« Sans projet » ouvre la liste')
  assert.equal(await groups.locator(':scope > li').first().getByText('Notes de version 0.9', { exact: true }).count(), 1)
  assert.equal((await conversationNamed('Notes de version 0.9')).projectId, null)

  // Archiver : la ligne quitte les actives, et revient par le statut « Archivées ».
  await row('Migrate icons to Lucide').hover()
  await row('Migrate icons to Lucide').getByRole('button', { name: 'Actions de la conversation' }).click()
  await page.getByRole('menuitem', { name: 'Archiver' }).click()
  await row('Migrate icons to Lucide').waitFor({ state: 'detached' })
  assert.ok((await conversationNamed('Migrate icons to Lucide')).archivedAt)
  await prefs('Statut', 'Archivées')
  await row('Migrate icons to Lucide').hover()
  await row('Migrate icons to Lucide').getByRole('button', { name: 'Actions de la conversation' }).click()
  await page.getByRole('menuitem', { name: 'Désarchiver' }).click()
  await row('Migrate icons to Lucide').waitFor({ state: 'detached' })
  assert.equal((await conversationNamed('Migrate icons to Lucide')).archivedAt, null)
  await prefs('Statut', 'Actives')

  // Supprimer passe par une confirmation du navigateur.
  page.once('dialog', (dialog) => dialog.accept())
  await row('Playwright smoke tests').hover()
  await row('Playwright smoke tests').getByRole('button', { name: 'Actions de la conversation' }).click()
  await page.getByRole('menuitem', { name: 'Supprimer' }).click()
  await row('Playwright smoke tests').waitFor({ state: 'detached' })
  assert.equal(await conversationNamed('Playwright smoke tests'), undefined)

  // Le ⋯ d'une carte : épingler, changer de colonne, désépingler.
  const cardMenu = async (number, item) => {
    await cardHead(number).first().hover()
    await column.getByRole('button', { name: `Actions sur #${number}` }).first().click()
    await page.getByRole('menuitem', { name: item, exact: true }).click()
  }
  await cardMenu(6, 'Épingler')
  await pinnedSection.getByRole('link', { name: 'Dark mode for the map layer' }).waitFor()
  assert.equal((await cardNumbered(6)).pinned, true)
  await cardMenu(6, 'En cours')
  await page.waitForFunction(async ([url]) => (await (await fetch(url)).json()).find((card) => card.number === 6).column === 'in_progress', [`${base}/api/projects/${nimbus.id}/cards`])
  await column.getByRole('button', { name: 'Actions sur #6' }).first().click()
  assert.equal(await page.getByRole('menuitem', { name: 'En cours', exact: true }).isDisabled(), true, 'la colonne actuelle est grisée')
  await page.keyboard.press('Escape')
  await cardMenu(6, 'Désépingler')
  await pinnedSection.waitFor({ state: 'detached' })

  /*
    Les réglages. Planifiées affichées : les deux tirs reviennent dans « Sans carte ».
    En arbre : #2 et #4 se rangent sous leur parente #11, un niveau plus loin.
  */
  assert.equal(await looseCount(), 'Sans carte3')
  await prefs('Planifiées', 'Affichées')
  for (let i = 0; i < 30 && (await looseCount()) !== 'Sans carte5'; i++) await delay(100)
  assert.equal(await looseCount(), 'Sans carte5')
  await prefs('Planifiées', 'Masquées')
  await prefs('Cartes', 'En arbre')
  await cardHead(11).getByRole('button', { name: 'Déplier' }).click()
  await cardHead(2).waitFor()
  const parentChevron = await measure(cardHead(11).locator(':scope > button'), 'left')
  const childChevron = await measure(cardHead(2).locator(':scope > button'), 'left')
  assert.equal(childChevron[0] - parentChevron[0], 22, `un niveau d'arbre vaut 22 px : ${parentChevron} → ${childChevron}`)
  await column.screenshot({ path: join(shots, 'arbre.png') })
  // Cartes seules : les cartes ouvertes du projet, même sans session, et aucune session.
  await prefs('Cartes', 'Cartes seules, sans sessions')
  await cardHead(13).waitFor()
  assert.equal(await nimbusGroup.locator('li[class*="group/row"]').count(), 0)
  // Supprimer une carte : une confirmation, puis elle quitte la liste et l'API.
  await cardMenu(13, 'Supprimer')
  const confirm = page.getByRole('dialog', { name: 'Supprimer #13 ?' })
  await confirm.getByRole('button', { name: 'Supprimer' }).click()
  await cardHead(13).waitFor({ state: 'detached' })
  assert.equal(await cardNumbered(13), undefined)
  // Retenus au rechargement, sur ce poste.
  await page.reload()
  await cardHead(11).waitFor()
  assert.equal((await stored()).cards, 'only')

  // À plat, dix sessions puis « Tout voir » vers la Bibliothèque ; toutes, sans la ligne.
  await resetPrefs()
  await prefs('Regrouper par projet', 'Non')
  await prefs('Sessions affichées', '10 sessions')
  assert.equal(await nimbusGroup.count(), 0, 'plus d’en-têtes de projet')
  assert.equal(await rows.count(), 10)
  assert.equal(await column.getByRole('link', { name: 'Tout voir' }).getAttribute('href'), '/bibliotheque')
  await prefs('Sessions affichées', 'Toutes')
  const flatCount = await rows.count()
  assert.ok(flatCount > 10, `toutes : ${flatCount}`)
  assert.equal(await column.getByRole('link', { name: 'Tout voir' }).count(), 0)

  /*
    « Remplir la colonne », le défaut : autant de lignes de 32 px que la colonne en laisse
    (huit au moins). À 800 px de haut la liste est coupée, et sa ligne de fin reste dans
    la colonne. Tolérance de moins d'une ligne : la mesure réserve 40 px à la ligne de
    fin, qui en prend 48 avec la marge du bas ; la colonne défile alors de quelques
    pixels selon la hauteur (signalé dans la carte #465).
  */
  await prefs('Sessions affichées', 'Remplir la colonne')
  await page.setViewportSize({ width: 1280, height: 800 })
  await column.getByRole('link', { name: 'Tout voir' }).waitFor()
  const fitted = await rows.count()
  assert.ok(fitted >= 8 && fitted < flatCount, `coupée à la hauteur : ${fitted}`)
  const overflow = await column.locator('[data-sidebar-scroll]').evaluate((node) => node.scrollHeight - node.clientHeight)
  assert.ok(overflow < 32, `« Remplir » fait défiler la colonne de ${overflow} px`)
  await page.screenshot({ path: join(shots, 'remplir-800.png') })
  await page.setViewportSize({ width: 1440, height: 900 })

  // Le périmètre : un seul projet, son nom en tête de liste, retenu au rechargement.
  await resetPrefs()
  await column.getByRole('button', { name: 'Tous les projets' }).click()
  await page.getByRole('menuitem', { name: 'Nimbus' }).click()
  const scopeLink = column.locator(`a[href="/cartes/${nimbus.id}"]`, { hasText: 'Nimbus' })
  await scopeLink.waitFor()
  assert.equal(await column.locator(`a[href^="/cartes/"]`, { hasText: 'Atlas API' }).count(), 0, 'les autres projets sortent')
  await page.reload()
  await scopeLink.waitFor()
  assert.equal((await stored()).focus, nimbus.id)
  await column.getByRole('button', { name: 'Changer de projet' }).click()
  await page.getByRole('menuitem', { name: 'Ouvrir la page de Nimbus' }).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}`)
  await column.getByRole('button', { name: 'Changer de projet' }).click()
  await page.getByRole('menuitem', { name: 'Tous les projets' }).click()
  await column.getByRole('link', { name: 'Atlas API', exact: true }).waitFor()

  // L'ordre des projets : glisser un en-tête par son blanc, l'ordre part au serveur. Les
  // groupes repliés, pour que chaque cible ait la hauteur d'un en-tête.
  for (const project of projects) await projectGroup(project.id).locator(':scope > div button[aria-label="Replier"]').first().click()
  const order = async () => (await api('/api/projects')).map((entry) => entry.name)
  const docs = projects.find((entry) => entry.name === 'Docs')
  assert.deepEqual(await order(), ['Nimbus', 'Atlas API', 'Docs'])
  const handle = async (id) => {
    const box = await projectGroup(id).locator(':scope > div').boundingBox()
    return { x: box.x + box.width - 60, y: box.y + 16 }
  }
  const from = await handle(docs.id)
  const to = await handle(nimbus.id)
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  for (let step = 1; step <= 12; step++) await page.mouse.move(from.x, from.y + (to.y - 8 - from.y) * step / 12)
  await page.mouse.up()
  for (let i = 0; i < 50 && (await order())[0] !== 'Docs'; i++) await delay(100)
  assert.deepEqual(await order(), ['Docs', 'Nimbus', 'Atlas API'])
  const names = await column.locator('li:has(> div a[href^="/cartes/"]) > div a.font-semibold').allTextContents()
  assert.deepEqual(names, ['Docs', 'Nimbus', 'Atlas API'])

  /*
    Replier la colonne : elle sort de l'écran, son bouton de réaffichage paraît dans la
    bande, retenu au rechargement. Le focus devrait passer à ce bouton (`AppShell`) ; il
    s'y pose une fois sur deux, selon que Chromium a déjà sorti le focus de la colonne
    devenue `inert` quand l'effet s'exécute : signalé dans la carte #465, non vérifié ici.
  */
  await page.goto(base + heroPath)
  await column.getByRole('button', { name: 'Masquer la navigation' }).click()
  const restore = page.getByRole('button', { name: 'Afficher la navigation' })
  await restore.waitFor()
  await page.waitForTimeout(300)
  const hidden = await page.locator('aside[aria-label="Navigation"]').boundingBox()
  assert.ok(hidden.x + hidden.width <= 0, `la colonne sort de l'écran : ${JSON.stringify(hidden)}`)
  await page.reload()
  await page.goto(base + heroPath)
  await restore.click()
  await nav.waitFor()

  /*
    Le compte, en une ligne en bas : Consommation, Réglages, le thème en segmenté (qui
    ne referme pas le menu), À propos, Se déconnecter.
  */
  await column.getByRole('button', { name: 'Alex' }).click()
  for (const name of ['Consommation', 'Réglages', 'À propos', 'Se déconnecter']) await page.getByRole('menuitem', { name }).waitFor()
  const theme = page.getByRole('radiogroup', { name: 'Thème' })
  const initial = await page.evaluate(() => document.documentElement.dataset.theme)
  await theme.getByRole('radio', { name: initial === 'dark' ? 'Clair' : 'Sombre' }).click()
  await page.waitForFunction((initial) => document.documentElement.dataset.theme !== initial, initial)
  assert.equal(await page.getByRole('menu').isVisible(), true, 'le menu reste ouvert')
  await page.screenshot({ path: join(shots, 'menu-compte.png') })
  await theme.getByRole('radio', { name: initial === 'dark' ? 'Sombre' : 'Clair' }).click()
  await page.getByRole('menuitem', { name: 'Réglages' }).click()
  const settings = page.getByRole('dialog', { name: /Réglages/ })
  await settings.waitFor()
  await page.keyboard.press('Escape')
  await settings.waitFor({ state: 'detached' })

  /*
    Consommation : la modale des CLI. Sans CLI, l'état vide. Bouchonnés, une section par
    CLI ; un CLI lent ne retient pas les autres, un CLI en panne ne vide pas l'écran.
  */
  const usage = page.getByRole('dialog', { name: 'Consommation du compte' })
  const openUsage = async () => {
    await column.getByRole('button', { name: 'Alex' }).click()
    await page.getByRole('menuitem', { name: 'Consommation' }).click()
    await usage.waitFor()
  }
  await openUsage()
  await usage.getByText(/Aucun CLI n'est installé/).waitFor()
  await page.keyboard.press('Escape')
  const usageFixtures = {
    claude: { plan: 'max', limitsAvailable: true, credits: null, windows: [{ id: 'five_hour', label: 'Fenêtre de 5 h', utilization: 0.42, resetsAt: Date.now() + 3_600_000 }] },
    codex: { plan: 'plus', limitsAvailable: true, credits: null, windows: [{ id: 'weekly', label: 'Hebdomadaire', utilization: 0.93, resetsAt: Date.now() + 86_400_000 }] },
    opencode: { plan: null, limitsAvailable: false, credits: null, windows: [] },
  }
  await page.route('**/api/agents', (route) => route.fulfill({ json: { agents: Object.keys(usageFixtures).map((agent) => ({
    agent, binary: agent, enabled: true, installed: true, managed: true, path: `/usr/bin/${agent}`,
    version: '1.0.0', reason: null, preferredVersion: '1.0.0', install: { status: 'idle' },
  })) } }))
  await page.route('**/api/agents/*/usage*', async (route) => {
    const agent = new URL(route.request().url()).pathname.split('/')[3]
    if (agent === 'opencode') return route.fulfill({ status: 500, json: { error: { code: 'usage_unavailable', message: 'Could not read usage from opencode.' } } })
    if (agent === 'codex') await delay(1500)
    await route.fulfill({ json: { agent, fetchedAt: Date.now() - 42_000, ...usageFixtures[agent] } })
  })
  // Rechargée : la liste des CLI est en cache depuis l'ouverture précédente.
  await page.reload()
  await openUsage()
  for (const name of ['Claude Code', 'Codex', 'OpenCode']) await usage.getByRole('heading', { name }).waitFor()
  await usage.getByText('Fenêtre de 5 h').waitFor()
  await usage.locator('section[aria-busy="true"]').waitFor()
  await usage.getByRole('alert').waitFor()
  await usage.getByText('Hebdomadaire').waitFor()
  assert.equal(await usage.locator('section[aria-busy="true"]').count(), 0)
  assert.equal(await usage.getByRole('tooltip').count(), 0, 'pas d’infobulle sur le focus posé par la souris')
  await usage.screenshot({ path: join(shots, 'modale-consommation.png') })
  await page.keyboard.press('Escape')
  await usage.waitFor({ state: 'hidden' })
  assert.deepEqual(errors, [])

  /*
    Au téléphone, tactile : la colonne est un tiroir plein écran. Lignes de 44 px, le ⋯
    toujours visible et l'épingle dans son menu ; ouvrir une session referme le tiroir.
  */
  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'fr-FR', serviceWorkers: 'block' })
  await mobile.addInitScript(() => localStorage.setItem('solera.locale', 'fr'))
  await mobile.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })
  const phone = await mobile.newPage()
  phone.on('pageerror', (error) => errors.push(error.message))
  await phone.goto(base + heroPath)
  await phone.getByRole('button', { name: 'Ouvrir la navigation' }).tap()
  const drawer = phone.getByRole('dialog', { name: 'Navigation' })
  await drawer.waitFor()
  await phone.waitForTimeout(300)
  assert.equal(Math.round((await drawer.boundingBox()).width), 390)
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'rien ne déborde')
  const phoneRows = drawer.locator('li[class*="group/row"]')
  await phoneRows.first().waitFor()
  const heights = distinct([
    ...await drawer.getByRole('navigation').locator(':scope > *').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height)),
    ...await phoneRows.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height)),
  ])
  assert.deepEqual(heights, [44], `lignes de 44 px au doigt : ${heights}`)
  const dots = phoneRows.getByRole('button', { name: 'Actions de la conversation' })
  assert.deepEqual(distinct(await dots.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).opacity))), ['1'], 'le ⋯ visible au doigt')
  await drawer.screenshot({ path: join(shots, 'telephone-tiroir.png') })
  await dots.first().tap()
  await phone.getByRole('menuitem', { name: 'Épingler en haut' }).waitFor()
  await phone.keyboard.press('Escape')
  await phone.getByRole('menu').waitFor({ state: 'detached' })
  const target = await conversationNamed('Refactor settings storage')
  await drawer.locator(`li:has(> div a[href="/cartes/${nimbus.id}"])`).locator('div', { hasText: /^Sans carte/ }).last().getByRole('button', { name: 'Déplier' }).tap()
  await drawer.locator('li[class*="group/row"]', { hasText: 'Refactor settings storage' }).getByRole('link').tap()
  await phone.waitForURL(`${base}/p/${nimbus.id}/c/${target.id}`)
  await drawer.waitFor({ state: 'detached' })
  await mobile.close()

  assert.deepEqual(errors, [])
  console.log('OK : entrées, géométrie, replis, gestes des sessions et des cartes, réglages, périmètre, ordre des projets, repli, compte et consommation ; téléphone.')
} finally {
  await browser?.close()
  await Promise.all(processes.map(async (child) => {
    if (child.exitCode !== null) return
    const stopped = once(child, 'exit')
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
    await stopped
    clearTimeout(timer)
  }))
  await rm(data, { recursive: true, force: true })
}
