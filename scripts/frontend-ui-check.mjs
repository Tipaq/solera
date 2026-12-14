import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './checks/browser.mjs'
import { closePanelButton, openProjectPanel, projectPageUrl } from './checks/panel.mjs'
import { checkEditor } from './checks/editor.mjs'
import { checkImage } from './checks/image.mjs'
import { checkIde } from './checks/ide.mjs'
import { checkDownloads } from './checks/downloads.mjs'
import { checkConversationInstructions } from './checks/conversation-instructions.mjs'
import { checkMedia } from './checks/media.mjs'
import { removeOnExit } from './checks/cleanup.mjs'

// Le parcours général de l'interface, avec les vrais composants et la vraie API, dans une
// base temporaire. Aucun CLI n'est activé. Il couvre :
// - la page carte (`/cartes/:id/:n`) : titre et description édités en place, ce que
//   l'API garde, un envoi refusé qui garde la saisie, les notes et les sessions ; au
//   téléphone, Infos et son menu d'état ;
// - la page du projet au téléphone et le focus de la navigation cachée ;
// - le panneau du projet, appelé par la palette : focus, éditeur, IDE, image, média,
//   téléchargements (`checks/*.mjs`) ;
// - la conversation et son panneau côte à côte, le « + » du composer, le tactile ;
// - la reprise du dernier fil, le brouillon de session (agent, quotas, envoi) ;
// - les réglages (apparence, colonne), la palette au repos et ses préfixes, la
//   séparation des comptes ; aucune exception ni débordement de 320 à 1440 px.
const root = fileURLToPath(new URL('../', import.meta.url))
const serverDir = join(root, 'apps/server')
const webDir = join(root, 'apps/web')
const data = removeOnExit(await mkdtemp(join(tmpdir(), 'solera-ui-check-')))
const processes = []
let browser

async function freePort() {
  const socket = createServer().listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const port = socket.address().port
  await new Promise((resolve) => socket.close(resolve))
  return port
}

function run(args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: 'pipe' })
  processes.push(child)
  child.diagnostics = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => { child.diagnostics = (child.diagnostics + chunk).slice(-6000) })
  }
  return child
}

async function ready(url, child) {
  for (let i = 0; i < 150; i++) {
    if (child.exitCode !== null) throw new Error(child.diagnostics)
    if (await fetch(url).then((response) => response.ok).catch(() => false)) return
    await delay(100)
  }
  throw new Error(`Server did not start: ${child.diagnostics}`)
}

try {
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
  const server = run(['--import', 'tsx', 'src/main.ts'], serverDir, env)
  const vite = run([join(webDir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], webDir, env)
  const base = `http://127.0.0.1:${webPort}`

  /**
   * Les réglages ne sont plus une page : l'ancienne adresse ouvre la modale et rend
   * la main à l'accueil. C'est le seul chemin que cette suite a pour l'ouvrir tant que
   * le menu du compte n'est pas porté.
   */
  const openSettings = async (target, section) => {
    await target.goto(`${base}/settings/${section}`)
    await target.getByRole('dialog', { name: 'Paramètres', exact: true }).waitFor()
  }
  await Promise.all([ready(`http://127.0.0.1:${apiPort}/api/health`, server), ready(base, vite)])
  const seed = run(['--import', 'tsx', 'src/cli/demo-seed.ts'], serverDir, env)
  const [seedCode] = await once(seed, 'exit')
  assert.equal(seedCode, 0, seed.diagnostics)

  browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', serviceWorkers: 'block' })
  await context.addInitScript((origin) => {
    // La visionneuse PDF du navigateur n'expose pas le stockage de l'application.
    if (window === window.top && location.origin === origin) localStorage.setItem('solera.locale', 'fr')
  }, new URL(base).origin)
  const login = await context.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })
  assert.ok(login.ok())
  const projects = await (await context.request.get(`${base}/api/projects`)).json()
  const project = projects.find((entry) => entry.name === 'Nimbus')
  const conversations = await (await context.request.get(`${base}/api/projects/${project.id}/conversations`)).json()
  const hero = conversations.find((entry) => entry.title === 'Add offline caching for forecasts')
  const cards = await (await context.request.get(`${base}/api/projects/${project.id}/cards`)).json()
  const card = cards.find((entry) => entry.number === 2)
  const projectPage = projectPageUrl(base, project)
  const cardPage = `${base}/cartes/${project.id}/${card.number}`
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const readCard = async () => (await (await context.request.get(`${base}/api/projects/${project.id}/cards`)).json()).find((entry) => entry.id === card.id)
  const patched = () => page.waitForResponse((entry) => entry.url().endsWith(`/api/cards/${card.id}`) && entry.request().method() === 'PATCH')

  // La page carte édite en place, sans mode ni brouillon : un clic ouvre le champ, sortir
  // enregistre, Échap annule. Ce qui compte est ce que l'API garde.
  await page.goto(cardPage)
  const heading = page.getByRole('heading', { level: 1 })
  await heading.getByText(card.title, { exact: true }).waitFor()
  const titleField = page.getByRole('textbox', { name: 'Titre de la carte', exact: true })
  await heading.getByTitle('Cliquer pour renommer').click()
  await titleField.fill('Un titre abandonné')
  await page.keyboard.press('Escape')
  await heading.getByText(card.title, { exact: true }).waitFor()
  const renamed = `${card.title} (renommée)`
  await heading.getByTitle('Cliquer pour renommer').click()
  assert.equal(await titleField.inputValue(), card.title, 'Échap n’a rien gardé')
  await titleField.fill(renamed)
  const titleSaved = patched()
  await page.keyboard.press('Enter')
  await titleSaved
  await heading.getByText(renamed, { exact: true }).waitFor()
  assert.equal((await readCard()).title, renamed)

  const description = page.getByRole('textbox', { name: 'Description', exact: true })
  const edited = `${card.description.trimEnd()}\n\nUne ligne ajoutée depuis la page carte.`
  await page.getByTitle('Cliquer pour modifier', { exact: true }).click()
  await description.fill('Un texte abandonné')
  await page.keyboard.press('Escape')
  await description.waitFor({ state: 'detached' })
  await page.getByTitle('Cliquer pour modifier', { exact: true }).click()
  await description.fill(edited)
  const bodySaved = patched()
  // Sortir du champ enregistre.
  await page.getByRole('heading', { name: 'Description', exact: true }).click()
  await bodySaved
  await page.getByText('Une ligne ajoutée depuis la page carte.', { exact: true }).waitFor()
  assert.equal((await readCard()).description, `${edited}\n`)
  assert.equal(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('solera.cardDraft:')).length), 0)

  // Un envoi refusé ne perd rien : le champ se rouvre avec ce qui avait été saisi et le
  // dit ; sortir à nouveau réessaie, Échap renonce (#471).
  const endpoint = `**/api/cards/${card.id}`
  const refuseWrites = (route) => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 500, json: { error: { code: 'ui_test_failure', message: 'Simulated write failure' } } })
    : route.continue()
  const saveFailed = page.getByRole('alert').filter({ hasText: 'Enregistrement impossible' })
  const refused = `${edited}\n\nUne ligne que le serveur refuse d’abord.`
  await page.route(endpoint, refuseWrites)
  await page.getByTitle('Cliquer pour modifier', { exact: true }).click()
  await description.fill(refused)
  await page.getByRole('heading', { name: 'Description', exact: true }).click()
  await saveFailed.waitFor()
  assert.equal(await description.inputValue(), refused, 'Un envoi refusé garde la description saisie')
  await page.unroute(endpoint)
  const retried = patched()
  await page.getByRole('heading', { name: 'Description', exact: true }).click()
  await retried
  await page.getByText('Une ligne que le serveur refuse d’abord.', { exact: true }).waitFor()
  await saveFailed.waitFor({ state: 'detached' })
  assert.equal((await readCard()).description, `${refused}\n`)

  await page.route(endpoint, refuseWrites)
  await heading.getByTitle('Cliquer pour renommer').click()
  await titleField.fill('Un titre refusé')
  await page.keyboard.press('Enter')
  await saveFailed.waitFor()
  assert.equal(await titleField.inputValue(), 'Un titre refusé', 'Un envoi refusé garde le titre saisi')
  await page.keyboard.press('Escape')
  await saveFailed.waitFor({ state: 'detached' })
  await heading.getByText(renamed, { exact: true }).waitFor()
  await page.unroute(endpoint)
  assert.equal((await readCard()).title, renamed)

  // Les notes se lisent ici, la plus récente d'abord, repliées sur leur première ligne.
  for (const body of ['Une première note, plus ancienne.', 'Une note récente.\n\nSon détail ne se lit qu’ouverte.']) {
    assert.ok((await context.request.post(`${base}/api/cards/${card.id}/notes`, { data: { body } })).ok())
    await delay(5)
  }
  await page.reload()
  const notes = page.locator('section', { has: page.getByRole('heading', { name: /^Notes/ }) })
  const older = notes.getByText('Une première note, plus ancienne.', { exact: true })
  const newer = notes.getByRole('button').filter({ hasText: 'Une note récente.' })
  await older.waitFor()
  const order = await notes.innerText()
  assert.ok(order.indexOf('Une note récente.') < order.indexOf('Une première note'), 'La note la plus récente vient en tête')
  assert.equal(await notes.getByText('Son détail ne se lit qu’ouverte.').count(), 0)
  await newer.click()
  await notes.getByText('Son détail ne se lit qu’ouverte.', { exact: true }).waitFor()

  // Ses sessions mènent à leur fil ; « Nouvelle session » s'ouvre sur place.
  const latestSession = card.conversations.filter((session) => !session.archivedAt).sort((a, b) => b.createdAt - a.createdAt)[0]
  assert.ok(latestSession)
  await page.getByRole('main').getByRole('button', { name: 'Nouvelle session', exact: true }).click()
  await page.getByPlaceholder(`Que doit faire la session sur #${card.number} ?`).waitFor()
  await page.getByRole('main').locator(`a[href$="/c/${latestSession.id}"]`).click()
  await page.waitForURL(`**/c/${latestSession.id}`)
  console.log('OK : page carte, titre et description en place (Échap, enregistrement, envoi refusé, API), notes, sessions.')

  // Au téléphone, la page du projet ne déborde pas, et la navigation cachée est inerte :
  // le focus y entre, y reste et revient au bouton qui l'a ouverte.
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(projectPage)
  await page.getByRole('textbox', { name: 'Chercher, #numéro…', exact: true }).waitFor()
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.evaluate(() => { document.body.tabIndex = -1; document.body.focus() })
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Ouvrir la navigation')
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Fermer la navigation')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await page.evaluate(() => document.activeElement.closest('[role="dialog"]')?.getAttribute('aria-label')), 'Navigation')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Ouvrir la navigation')
  console.log('OK : page du projet au téléphone, navigation invisible inerte, focus contenu et restitué.')

  // La page carte au téléphone : Infos passe par-dessus la page, et le menu d'état y est
  // superposé — Échap ferme le menu, pas le panneau.
  await page.goto(`${base}/cartes/${project.id}/1`)
  const infos = page.getByRole('complementary', { name: 'Infos', exact: true })
  if (!(await infos.isVisible())) await page.getByRole('button', { name: 'Ouvrir le panneau Infos', exact: true }).click()
  await infos.waitFor()
  assert.equal(Math.round((await infos.boundingBox()).width), 390, 'Infos prend la largeur du téléphone')
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  const stateMenu = () => infos.locator('dt', { hasText: 'État' }).locator('xpath=following-sibling::dd[1]').getByRole('button')
  await stateMenu().click()
  await page.getByRole('menu').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('menu').waitFor({ state: 'hidden' })
  assert.equal(await infos.isVisible(), true, 'Échap dans le menu laisse Infos ouvert')
  await stateMenu().click()
  const moved = page.waitForResponse((entry) => /\/api\/cards\/[^/]+$/.test(entry.url()) && entry.request().method() === 'PATCH')
  await page.getByRole('menuitem', { name: 'À vérifier', exact: true }).click()
  await moved
  const first = (await (await context.request.get(`${base}/api/projects/${project.id}/cards`)).json()).find((entry) => entry.number === 1)
  assert.equal(first.column, 'review')
  await infos.getByRole('button', { name: 'Fermer le panneau', exact: true }).click()
  await infos.waitFor({ state: 'hidden' })
  console.log('OK : page carte au téléphone, Infos par-dessus, menu d’état superposé.')

  // Le panneau du projet n'a pas de bouton : la palette l'appelle.
  await openProjectPanel(page, base, project)
  const workspace = page.getByRole('dialog', { name: 'Panneau du workspace', exact: true })
  await workspace.waitFor()
  // Plus de vue Recherche dans le panneau (#461) : un fichier s'y ouvre par Ctrl+P.
  const filePicker = page.getByRole('dialog', { name: 'Ouvrir un fichier', exact: true })
  await page.locator('[data-panel="workspace"]').focus()
  await page.keyboard.press('Control+p')
  await filePicker.getByRole('combobox').fill('README')
  await page.keyboard.press('Escape')
  await filePicker.waitFor({ state: 'hidden' })
  assert.equal(await workspace.isVisible(), true, 'Escape in the file picker must not close the workspace')
  await page.locator('[data-panel="workspace"]').focus()
  await page.keyboard.press('Control+p')
  await filePicker.getByRole('combobox').fill('README.md')
  await filePicker.getByRole('option', { name: 'README.md', exact: true }).click()
  await workspace.getByRole('button', { name: 'Source', exact: true }).click()
  const code = page.locator('[data-panel="workspace"] .cm-content').first()
  await code.waitFor()
  await code.evaluate((node) => { window.uiEditorNode = node })
  await code.click()
  await page.keyboard.press('Escape')
  assert.equal(await workspace.isVisible(), true, 'Escape remains available inside the editor')
  await page.setViewportSize({ width: 1440, height: 900 })
  assert.equal(await code.evaluate((node) => node === window.uiEditorNode), true)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await code.evaluate((node) => node === window.uiEditorNode), true, 'Resizing must retain the editor DOM')
  await (await closePanelButton(page)).focus()
  // Au clavier, le premier Échap ferme l'aide du bouton avant le panneau.
  await page.getByRole('tooltip').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('tooltip').waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  await page.locator('[data-panel="workspace"]').waitFor({ state: 'hidden' })
  console.log('OK : focus du panneau, ouverture rapide, raccourcis de l’éditeur et redimensionnement sans remontage.')

  await checkEditor({ page, context, base, project })
  await checkIde({ page, context, base, project })
  await checkImage({ page, base, project })
  await checkMedia({ page, context, base, project })
  // Le contrôle multimédia laisse le panneau ouvert ; repartir de la page seule.
  await (await closePanelButton(page)).click()
  await checkDownloads({ page, context, base, project, hero, data })
  await checkConversationInstructions({ page, context, base, project, hero })


  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`${base}/p/${project.id}/c/${hero.id}`)
  await page.getByRole('button', { name: 'Ouvrir le panneau', exact: true }).click()
  const panel = page.locator('[data-panel="workspace"]')
  // Accoler et élargir se règlent à la poignée depuis que le panneau n'a plus
  // d'en-tête pour les porter.
  const grip = page.getByRole('separator', { name: /^Largeur du panneau/ })
  await grip.waitFor()
  const composer = page.locator('form').filter({ has: page.getByPlaceholder('Écris ton message...') })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-panel="workspace"]')).translate === '0px')
  const docked = await panel.boundingBox()
  const composerBounds = await composer.boundingBox()
  assert.ok(composerBounds.width >= 400 && docked.width >= 320)
  assert.ok(composerBounds.x + composerBounds.width <= docked.x + 1, 'The panel must not cover the conversation')
  await panel.getByRole('button', { name: 'Git', exact: true }).click()
  await grip.dblclick()
  assert.ok((await panel.boundingBox()).width > docked.width, 'Double-clicking the grip lays the panel over the thread')
  assert.equal(await panel.getByRole('button', { name: 'Git', exact: true }).getAttribute('aria-pressed'), 'true')
  // Le clavier, lui, parcourt les trois : le plein écran n'est pas au double-clic,
  // parce qu'on n'en revient pas par la poignée, qui n'y existe plus.
  await grip.focus()
  await page.keyboard.press('Enter')
  assert.equal(await panel.getAttribute('data-fullscreen'), 'true')
  await panel.getByRole('button', { name: 'Quitter le plein écran', exact: true }).click()
  assert.equal(await panel.getAttribute('data-fullscreen'), null)
  await grip.dblclick()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => Math.round(document.querySelector('[data-panel="workspace"]').getBoundingClientRect().width) === innerWidth)
  await (await closePanelButton(page)).click()
  await panel.waitFor({ state: 'hidden' })
  // Joindre, les skills, les serveurs et les réglages ont quitté la rangée : ils sont
  // derrière le « + », dont la surface navigue entre quatre vues.
  const plus = page.getByRole('button', { name: /^Joindre, skills, serveurs, paramètres/ })
  await plus.click()
  const plusSheet = page.getByRole('dialog', { name: 'Ajouter et régler', exact: true })
  await plusSheet.waitFor()
  // La cible tactile survit au déménagement : l'entrée du menu fait ses 44 px.
  assert.equal(await plusSheet.getByRole('button', { name: 'Joindre un fichier', exact: true })
    .evaluate((node) => node.getBoundingClientRect().height >= 44), true)
  for (const entry of ['Skills et commandes', 'Serveurs MCP', 'Paramètres de la session']) {
    await plusSheet.getByRole('button', { name: new RegExp(`^${entry}`) }).waitFor()
  }
  // Les serveurs MCP ont quitté le panneau : leur liste vit ici, et l'écriture dans
  // une modale montée par la coque — un dialogue rendu dans un menu mourrait avec lui.
  await plusSheet.getByRole('button', { name: /^Serveurs MCP/ }).click()
  await page.getByRole('button', { name: /^Ajouter ou régler un serveur/ }).click()
  const registry = page.getByRole('dialog', { name: 'Gérer les serveurs MCP', exact: true })
  await registry.waitFor()
  await registry.getByRole('button', { name: 'Déclarer le serveur', exact: true }).waitFor()
  await registry.getByRole('button', { name: 'Fermer', exact: true }).click()
  await registry.waitFor({ state: 'hidden' })
  // La surface du « + » est restée dessous, sur sa vue MCP — fermer la modale y
  // ramène, et c'est bien ce qu'on veut. Le contrôle suivant repart de sa racine.
  const mcpView = page.getByRole('dialog', { name: 'Serveurs MCP', exact: true })
  await mcpView.waitFor()
  await page.keyboard.press('Escape')
  await mcpView.waitFor({ state: 'hidden' })
  await plus.click()
  await plusSheet.waitFor()

  // Les réglages s'ouvrent en menu — une ligne par catégorie, sa valeur à droite — et
  // chaque catégorie ouvre ses options dans la même surface.
  await plusSheet.getByRole('button', { name: /^Paramètres de la session/ }).click()
  const settingsMenu = page.getByRole('dialog', { name: 'Paramètres de la session', exact: true })
  await settingsMenu.getByRole('button', { name: /^Permissions/ }).click()
  const permissions = page.getByRole('dialog', { name: 'Permissions', exact: true })
  await permissions.getByRole('radio', { name: /^Demander/ }).waitFor()
  await page.keyboard.press('Escape')
  await permissions.waitFor({ state: 'hidden' })
  assert.equal(await plus.evaluate((node) => node.getBoundingClientRect().height >= 44), true)
  // L'effort a rejoint le menu du modèle ; la puce du modèle reste dans la rangée.
  assert.equal(await page.getByRole('button', { name: /^Effort de réflexion/ }).count(), 0)
  await page.getByRole('button', { name: /^Modèle :/ }).waitFor()
  console.log('OK : conversation et panneau côte à côte, agrandissement, repli mobile et réglages accessibles.')

  // Au doigt, la rangée garde ses 44 px même au large : `md:` rétrécit le « + » que
  // la requête `pointer-coarse` doit ramener à la cible tactile.
  const touch = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', serviceWorkers: 'block', hasTouch: true, storageState: await context.storageState() })
  const touchPage = await touch.newPage()
  await touchPage.goto(`${base}/p/${project.id}/c/${hero.id}`)
  const touchPlus = touchPage.getByRole('button', { name: /^Joindre, skills, serveurs, paramètres/ })
  await touchPlus.waitFor()
  assert.equal(await touchPlus.evaluate((node) => node.getBoundingClientRect().height >= 44), true)
  await touch.close()

  for (const width of [320, 390, 768, 1024, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Overflow at ${width}px`)
  }

  // L'activité et sa modale ne sont plus vérifiées ici : la carte #11 les a réécrites
  // (quatre filtres croisés d'un projet, une ligne par session) et `activity-ui-check.mjs`
  // les garde en entier, socket compris. Ce qui restait ici visait l'ancienne « Activité
  // globale », ses onglets *Ensemble* et sa section *Viennent de s'arrêter*, qui n'existent
  // plus. Une seule suite pour une seule interface.

  // La reprise du dernier fil ne traverse ni un compte ni un projet devenu inaccessible.
  const heroPath = `/p/${project.id}/c/${hero.id}`
  await page.goto(base + heroPath)
  await page.locator('textarea').waitFor()
  await page.goto(base + '/projects/new')
  await page.goto(base + '/')
  await page.waitForURL(base + heroPath)
  const currentUser = await (await context.request.get(base + '/api/auth/me')).json()
  await page.goto(base + '/projects/new')
  await page.evaluate(({ id }) => localStorage.setItem(`solera.lastContext:${id}`, '/p/deleted/c/inaccessible'), currentUser)
  await page.goto(base + '/')
  await page.waitForURL(/\/p\/(?!deleted)[^/]+\/c\//)
  assert.notEqual(new URL(page.url()).pathname, '/p/deleted/c/inaccessible')
  console.log('OK : reprise du fil, repli après suppression du contexte.')

  // Les CLI restent désactivés côté serveur. Des sondes fixes rendent le formulaire
  // manipulable sans lancer un agent, et l'envoi est intercepté avant toute création.
  await page.route('**/api/agents', async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    json.agents = json.agents.map((entry) => ({ ...entry, enabled: true, installed: true, reason: null, version: null }))
    await route.fulfill({ json })
  })
  await page.route('**/api/agents/*/models', (route) => route.fulfill({ json: { models: [], modes: [], account: null, fetchedAt: Date.now() } }))
  await page.route('**/api/projects/*/commands?*', (route) => route.fulfill({ json: { commands: [] } }))
  // L'aperçu de consommation des cartes : la dernière sonde que le serveur a gardée,
  // jamais une sonde lancée par l'ouverture du brouillon.
  const probed = (agent) => ({
    agent, plan: 'Test', limitsAvailable: true, credits: null, fetchedAt: Date.now(),
    windows: [{ id: 'session', label: 'Session', utilization: 0.95, resetsAt: Date.now() + 3_600_000 }, { id: 'week', label: 'Semaine', utilization: 0.25, resetsAt: null }],
  })
  // Codex ne se choisit qu'avec un compte de Solera connecté (#147) : sans lui, sa carte
  // mène à la connexion au lieu d'être un choix.
  const codexAccount = {
    id: 'codex-ui', label: 'Codex', status: 'ready', authMode: 'chatgpt', email: null, planType: null,
    createdAt: Date.now(), updatedAt: Date.now(),
  }
  await page.route('**/api/codex-accounts', (route) => route.fulfill({ json: { accounts: [codexAccount] } }))
  // La carte du CLI choisi lit l'aperçu de son compte : Codex, une fois choisi, le sien.
  await page.route('**/api/agents/usage/peek', (route) => route.fulfill({ json: {
    entries: [
      ...['claude', 'codex'].map((agent) => ({ agent, account: null, probed: probed(agent), live: [] })),
      { agent: 'codex', account: codexAccount.id, probed: probed('codex'), live: [] },
    ],
  } }))
  await page.goto(`${base}/p/${project.id}/c/new?agent=claude`)
  const message = page.getByPlaceholder('Écris ton message...')
  await message.waitFor()
  await message.fill('Un brouillon qui doit rester en changeant d’agent.')
  const claude = page.getByRole('radio', { name: 'Claude Code', exact: true })
  const codex = page.getByRole('radio', { name: 'Codex', exact: true })
  await claude.focus()
  await page.keyboard.press('ArrowRight')
  assert.equal(await codex.isChecked(), true, 'Agent selection must support arrow keys')
  assert.equal(await message.inputValue(), 'Un brouillon qui doit rester en changeant d’agent.')
  // La consommation se lit sur la carte de chaque CLI, sa fenêtre la plus chargée en
  // tête : un quota presque épuisé se voit avant d'envoyer.
  const picker = page.getByRole('group', { name: 'Agent', exact: true })
  await picker.locator('label', { has: codex }).getByText('Session · 95 %', { exact: true }).waitFor()
  assert.equal(await picker.locator('label', { has: claude }).getByText('Session · 95 %', { exact: true }).isVisible(), true, 'A nearly exhausted quota must be visible')

  let submitted
  await page.route(`**/api/projects/${project.id}/conversations`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    submitted = route.request().postDataJSON()
    await route.fulfill({ status: 500, json: { error: { code: 'ui_test_failure', message: 'Simulated creation failure' } } })
  })
  assert.equal(submitted, undefined)
  await page.getByRole('button', { name: 'Envoyer le message', exact: true }).click()
  await page.getByRole('alert').waitFor()
  assert.equal(submitted.agent, 'codex')
  assert.equal(submitted.worktreeId, null)
  assert.equal(submitted.firstMessage.text, await message.inputValue())
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await page.evaluate(() => document.querySelector('main > div > div').scrollTop = 0)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `Draft overflow at ${width}px`)
    const box = await page.getByRole('button', { name: 'Envoyer le message', exact: true }).boundingBox()
    assert.ok(box.y + box.height <= 844, `Send button below viewport at ${width}px`)
  }
  console.log('OK : choix de l’agent au clavier, brouillon conservé, quotas visibles et envoi accessible.')

  await openSettings(page, 'apparence')
  for (const group of ['Toi', 'Les agents', 'Le serveur']) {
    await page.getByRole('heading', { name: group, exact: true }).waitFor()
  }
  const size = page.getByRole('slider', { name: 'Taille du texte', exact: true })
  assert.equal(await size.getAttribute('aria-valuetext'), '15 px')
  await size.focus()
  // L'enregistrement sur le compte est différé d'une demi-seconde, le temps que le
  // curseur se pose. Recharger avant son départ ferait réappliquer l'ancienne copie
  // du compte : c'est elle qui fait foi, pas le cache local.
  const appearanceSaved = () => page.waitForResponse((response) =>
    response.url().endsWith('/api/me/settings') && response.request().method() === 'PATCH')
  const settingsSaved = appearanceSaved()
  await page.keyboard.press('ArrowRight')
  assert.equal(await size.getAttribute('aria-valuetext'), '16 px')
  await settingsSaved
  await openSettings(page, 'apparence')
  await size.waitFor()
  assert.equal(await size.getAttribute('aria-valuetext'), '16 px')


  const neutral = page.getByRole('radio', { name: 'Neutre', exact: true })
  await page.getByText('Paramètres fins des couleurs', { exact: true }).click()
  const hue = page.getByRole('slider', { name: 'Teinte', exact: true })
  await hue.focus()
  await page.keyboard.press('ArrowRight')
  const customHue = await hue.inputValue()
  const presetSaved = appearanceSaved()
  await neutral.check()
  assert.equal(await page.evaluate(() => localStorage.getItem('solera.tint')), '0')
  assert.equal(await hue.inputValue(), customHue, 'A background preset preserves the accent hue')
  assert.equal(await size.getAttribute('aria-valuetext'), '16 px', 'A preset preserves reading settings')
  // Même règle que pour la taille : le rechargement attend l'envoi au compte.
  await presetSaved
  await openSettings(page, 'apparence')
  await neutral.waitFor()
  assert.equal(await neutral.isChecked(), true)
  await page.getByRole('radio', { name: 'Discret', exact: true }).check()
  assert.equal(await page.evaluate(() => localStorage.getItem('solera.tint')), '0.25')
  await page.getByRole('radio', { name: 'Sombre contrasté', exact: true }).click()
  assert.equal(await page.getByRole('radio', { name: 'Discret', exact: true }).count(), 0)
  await page.getByRole('radio', { name: 'Clair', exact: true }).click()
  assert.equal(await page.getByRole('radio', { name: 'Discret', exact: true }).isChecked(), true)
  console.log('OK : ambiances persistantes, teinte et lecture conservées, thème contrasté respecté.')

  // La colonne, sous Apparence : ce qu'on en décroche tient d'un chargement à
  // l'autre, et les deux lieux figés n'ont pas d'interrupteur à tenter.
  await openSettings(page, 'apparence')
  const settings = page.getByRole('dialog', { name: 'Paramètres', exact: true })
  await settings.getByRole('heading', { name: 'La colonne', exact: true }).waitFor()
  const skillsPlace = settings.getByRole('switch', { name: /^Skills/ })
  assert.equal(await skillsPlace.getAttribute('aria-checked'), 'true')
  await skillsPlace.click()
  assert.equal(await page.evaluate(() => localStorage.getItem('solera.display.skills')), '0')
  assert.equal(await settings.getByRole('switch', { name: /^Fils/ }).count(), 0, 'Fils ne se décroche pas')
  await openSettings(page, 'apparence')
  assert.equal(await settings.getByRole('switch', { name: /^Skills/ }).getAttribute('aria-checked'), 'false')
  await settings.getByRole('button', { name: 'Fermer les Paramètres', exact: true }).first().click()
  await settings.waitFor({ state: 'hidden' })
  console.log('OK : réglages en modale, trois groupes, colonne persistante.')

  // La palette élargie : au repos elle propose ce qu'on rouvre et les gestes, à la
  // frappe elle groupe par famille, et un préfixe va droit à l'une d'elles.
  await page.goto(projectPage)
  await page.getByRole('textbox', { name: 'Chercher, #numéro…', exact: true }).waitFor()
  await page.keyboard.press('Control+k')
  const palette = page.getByRole('dialog', { name: 'Rechercher', exact: true })
  await palette.getByText('Reprendre', { exact: true }).waitFor()
  await palette.getByText('Gestes', { exact: true }).waitFor()
  await palette.getByRole('button', { name: /^Ouvrir les Paramètres/ }).waitFor()
  await palette.getByRole('textbox').fill('#')
  await palette.getByText('Cartes', { exact: true }).waitFor()
  assert.equal(await palette.getByText('Gestes', { exact: true }).count(), 0,
    'Un préfixe ne laisse que sa famille')
  await palette.getByRole('textbox').fill('')
  await page.keyboard.press('Escape')
  await palette.waitFor({ state: 'hidden' })
  console.log('OK : palette au repos, groupée par famille, et ses préfixes.')

  const createdUser = await context.request.post(base + '/api/users', { data: { username: 'ui-reader', displayName: 'UI Reader', password: 'ui-test-password', isAdmin: false } })
  assert.ok(createdUser.ok())
  const other = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', serviceWorkers: 'block', storageState: await context.storageState() })
  const otherLogin = await other.request.post(base + '/api/auth/login', { data: { username: 'ui-reader', password: 'ui-test-password' } })
  assert.ok(otherLogin.ok())
  // Un compte ouvert par un administrateur a sa visite due : passée ici, c'est la
  // séparation des comptes qu'on vérifie, pas la visite (sa suite : test:onboarding-ui).
  const settled = await other.request.patch(base + '/api/me/settings', { data: { onboarding: { pending: false } } })
  assert.ok(settled.ok())
  assert.equal((await other.request.get(`${base}/api/projects/${project.id}/file/download?path=package.json`)).status(), 404)
  assert.equal((await other.request.get(`${base}/api/conversations/${hero.id}/file/download?path=package.json`)).status(), 404)
  const otherPage = await other.newPage()
  otherPage.on('pageerror', (error) => errors.push(error.message))
  await openSettings(otherPage, 'profil')
  await otherPage.getByRole('heading', { name: 'Toi', exact: true }).waitFor()
  assert.equal(await otherPage.getByRole('button', { name: /^Utilisateurs/ }).count(), 0,
    'Une section réservée aux administrateurs ne figure pas dans la liste')
  await otherPage.getByRole('button', { name: 'Fermer les Paramètres', exact: true }).first().click()
  await otherPage.evaluate(({ id, path }) => {
    localStorage.setItem(`solera.lastContext:${id}`, path)
  }, { id: currentUser.id, path: heroPath })
  await otherPage.goto(base + '/')
  const visibleProjects = await (await other.request.get(base + '/api/projects')).json()
  const visibleConversations = await (await other.request.get(base + '/api/conversations')).json()
  const mostRecent = visibleConversations.filter((entry) => !entry.archivedAt).sort((a, b) => b.updatedAt - a.updatedAt)[0]
  if (mostRecent) await otherPage.waitForURL(`**/p/${mostRecent.projectId}/c/${mostRecent.id}`)
  else if (visibleProjects.length) await otherPage.waitForURL(`**/p/${visibleProjects[0].id}/c/new`)
  else await otherPage.getByRole('main').getByText('Aucun projet', { exact: true }).waitFor()
  assert.notEqual(new URL(otherPage.url()).pathname + new URL(otherPage.url()).search, heroPath, 'One account must not resume the context of another')
  await other.close()
  console.log('OK : réglages regroupés, unités lisibles persistantes et séparation des comptes.')

  assert.deepEqual(errors, [])
  console.log('OK : aucune exception navigateur ni débordement du document de 320 à 1440 px.')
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
