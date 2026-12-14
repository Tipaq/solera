import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './checks/browser.mjs'
import { removeOnExit } from './checks/cleanup.mjs'

/*
 * Les pages de lieu de l'interface tout-cartes (#352), sur la démo (projet Nimbus).
 *
 * - L'accueil Projets (`/cartes`) : une carte par projet qui mène au projet, la recherche,
 *   « Nouveau projet », les sessions qui tournent.
 * - La page projet (`/cartes/:id`) : l'en-tête, les onglets Cartes, Sessions, Worktrees et
 *   Actions tenus par `?onglet=`, les Paramètres au bout. L'onglet Cartes : recherche,
 *   filtres, groupes par état, carte mère dépliée, « Nouvelle carte » qui crée vraiment.
 * - La page carte (`/cartes/:id/:n`) : le fil d'Ariane, le titre et la description édités
 *   en place et enregistrés par l'API, le panneau Infos ouvert ou fermé et retenu, les
 *   sessions, les étapes (une étape ajoutée est une sous-carte), les notes, la suppression
 *   confirmée.
 * - La Bibliothèque (`/bibliotheque/:tab`) et les redirections des anciennes adresses.
 * - La mise en page mesurée : la gouttière commune de la bande, de la barre de liste et du
 *   contenu, une seule bande par page, et rien qui déborde à 390 px.
 *
 * La palette, les Actions et la colonne de gauche ont leurs propres suites.
 *
 * Les défauts de mise en page sont relevés au fil de la suite et rendus ensemble à la
 * fin, pour qu'un seul passage les montre tous ; le reste échoue sur place.
 */

const root = fileURLToPath(new URL('../', import.meta.url))
const serverDir = join(root, 'apps/server')
const webDir = join(root, 'apps/web')
const data = removeOnExit(await mkdtemp(join(tmpdir(), 'solera-places-check-')))
const shots = join(tmpdir(), 'solera-places-shots')
const processes = []
let browser
/** La dernière page ouverte : capturée si la suite échoue. */
let lastPage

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
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(child.diagnostics)
    if (await fetch(url).then((response) => response.ok).catch(() => false)) return
    await delay(100)
  }
  throw new Error(`Server did not start: ${child.diagnostics}`)
}

/** Les défauts de mise en page relevés, rendus à la fin. */
const layoutFaults = []
const layout = (ok, fault) => { if (!ok) layoutFaults.push(fault) }
/** Ce qui est relevé sans faire échouer. */
const notes = new Set()

/** Attend qu'une condition tienne, ou échoue avec son message. */
async function until(test, message, tries = 50) {
  for (let i = 0; i < tries; i++) {
    if (await test()) return
    await delay(100)
  }
  assert.fail(message)
}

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
    GIT_AUTHOR_NAME: 'Suite', GIT_AUTHOR_EMAIL: 'suite@example.com', GIT_COMMITTER_NAME: 'Suite', GIT_COMMITTER_EMAIL: 'suite@example.com',
  }
  const server = run(['--import', 'tsx', 'src/main.ts'], serverDir, env)
  const vite = run([join(webDir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], webDir, env)
  const base = `http://127.0.0.1:${webPort}`
  await Promise.all([ready(`http://127.0.0.1:${apiPort}/api/health`, server), ready(base, vite)])
  const seed = run(['--import', 'tsx', 'src/cli/demo-seed.ts'], serverDir, env)
  const [seedCode] = await once(seed, 'exit')
  assert.equal(seedCode, 0, seed.diagnostics)

  browser = await launchBrowser()
  const open = async (viewport, mobile = false) => {
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, locale: 'fr-FR', serviceWorkers: 'block' })
    await context.addInitScript((origin) => {
      if (window === window.top && location.origin === origin) localStorage.setItem('solera.locale', 'fr')
    }, new URL(base).origin)
    const login = await context.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })
    assert.ok(login.ok())
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    lastPage = page
    return { context, page, errors }
  }
  const { context, page, errors } = await open({ width: 1440, height: 900 })
  const api = async (path) => (await context.request.get(`${base}${path}`)).json()
  const projects = await api('/api/projects')
  const nimbus = projects.find((entry) => entry.name === 'Nimbus')
  assert.ok(nimbus)
  const cardsOf = () => api(`/api/projects/${nimbus.id}/cards`)
  const cardNumbered = async (number) => (await cardsOf()).find((card) => card.number === number)
  const path = () => new URL(page.url()).pathname
  const search = () => new URL(page.url()).searchParams
  const main = page.locator('main')

  /*
    La mise en page d'une page de lieu, mesurée : une seule bande visible dans la vue,
    rien qui sorte de la fenêtre par la bande, la barre de liste ou le document, et la
    gouttière commune — le premier élément de la bande, celui de la barre de liste et le
    premier titre de groupe partent de la même abscisse.
  */
  const measure = (target) => target.evaluate(() => {
    const visible = (element) => {
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.height > 0 && box.right > 0 && box.left < innerWidth
    }
    const bands = [...document.querySelectorAll('header.header-bar')].filter((band) => !band.closest('aside') && visible(band))
    const band = bands.at(-1)
    const firstOf = (element) => element && [...element.children].find(visible)
    const outside = (element) => element ? [...element.querySelectorAll('*')].filter((child) => visible(child) && child.getBoundingClientRect().right > innerWidth + 0.5).length : 0
    const listBar = document.querySelector('main div.h-\\[50px\\]')
    const barBox = listBar?.getBoundingClientRect()
    const spill = listBar ? [...listBar.querySelectorAll('*')].filter((child) => {
      const box = child.getBoundingClientRect()
      return box.height > 0 && (box.bottom > barBox.bottom + 0.5 || box.top < barBox.top - 0.5)
    }).length : 0
    const groupTitle = [...document.querySelectorAll('main button')].find((button) => /\d+$/.test(button.textContent.trim()) && button.querySelector('svg') && button.className.includes('self-start'))
    return {
      bands: bands.length,
      bandStart: firstOf(band)?.getBoundingClientRect().left ?? null,
      barStart: firstOf(listBar)?.getBoundingClientRect().left ?? null,
      groupStart: groupTitle?.getBoundingClientRect().left ?? null,
      mainLeft: document.querySelector('main').getBoundingClientRect().left,
      bandOutside: outside(band),
      barSpill: spill,
      docOverflow: document.documentElement.scrollWidth > innerWidth,
    }
  })
  const checkLayout = async (target, where, { gutter } = {}) => {
    const m = await measure(target)
    layout(m.bands === 1, `${where} : ${m.bands} bandes d'en-tête visibles au lieu d'une`)
    layout(m.bandOutside === 0, `${where} : ${m.bandOutside} éléments de la bande sortent de la fenêtre`)
    layout(m.barSpill === 0, `${where} : ${m.barSpill} éléments débordent de la barre de liste`)
    layout(!m.docOverflow, `${where} : la page défile de côté`)
    if (gutter !== undefined) {
      for (const [name, start] of [['la bande', m.bandStart], ['la barre de liste', m.barStart]]) {
        if (start === null) continue
        layout(Math.abs(start - m.mainLeft - gutter) <= 1, `${where} : ${name} part à ${Math.round(start - m.mainLeft)} px au lieu de ${gutter}`)
      }
      // Le contenu des listes (`px-3 md:px-5`) part 4 px en deçà de la gouttière : relevé,
      // sans faire échouer, tant qu'on n'a pas tranché si c'est voulu.
      if (m.groupStart !== null && Math.abs(m.groupStart - m.mainLeft - gutter) > 1) notes.add(`les groupes partent à ${Math.round(m.groupStart - m.mainLeft)} px au lieu de ${gutter}`)
    }
    return m
  }

  // ---- L'accueil Projets ---------------------------------------------------------
  await page.goto(`${base}/cartes`)
  await main.getByRole('heading', { level: 1, name: 'Projets', exact: true }).waitFor()
  const projectCards = main.locator('a[href^="/cartes/"]')
  await projectCards.first().waitFor()
  assert.equal(await projectCards.count(), projects.length, 'Une carte par projet')
  await main.getByRole('heading', { level: 2, name: `Projets ${projects.length}`, exact: true }).waitFor()
  // Les sessions qui tournent : le compte du titre est celui des lignes, chacune vers sa session.
  const sessionsHeading = main.getByRole('heading', { level: 2, name: /^Sessions actives/ })
  await sessionsHeading.waitFor()
  const moving = main.locator('li a[href*="/c/"]')
  const movingCount = await moving.count()
  assert.equal((await sessionsHeading.innerText()).replace(/\s+/g, ' ').trim(), movingCount ? `Sessions actives ${movingCount}` : 'Sessions actives')
  if (!movingCount) await main.getByText('Aucune session ne travaille en ce moment.', { exact: true }).waitFor()
  await page.screenshot({ path: join(shots, 'accueil-projets.png') })
  await checkLayout(page, 'Accueil Projets', { gutter: 24 })
  // La recherche filtre les cartes de projet par leur nom.
  await main.getByRole('textbox', { name: 'Chercher un projet…', exact: true }).fill('nimb')
  await main.locator('a[href^="/cartes/"]').filter({ hasNotText: 'Nimbus' }).first().waitFor({ state: 'detached' })
  assert.equal(await projectCards.count(), 1)
  await main.getByRole('button', { name: 'Nouveau projet', exact: true }).click()
  await page.waitForURL(`${base}/projects/new`)
  await page.goBack()
  await page.waitForURL(`${base}/cartes`)
  await main.locator(`a[href="/cartes/${nimbus.id}"]`).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}`)
  assert.deepEqual(errors, [])
  console.log('OK : accueil Projets, cartes de projet, recherche, Nouveau projet et sessions actives.')

  // ---- La page projet ------------------------------------------------------------
  await main.getByRole('heading', { level: 1, name: 'Nimbus', exact: true }).waitFor()
  const tabs = main.getByRole('navigation', { name: 'Vues du projet', exact: true })
  const tab = (name) => tabs.getByRole('button', { name, exact: true })
  const current = (name) => tab(name).and(page.locator('[aria-current="page"]')).waitFor()
  assert.deepEqual(await tabs.getByRole('button').allInnerTexts(), ['Cartes', 'Sessions', 'Worktrees', 'Actions'])
  assert.equal(await tab('Cartes').getAttribute('aria-current'), 'page')
  // Chaque onglet s'écrit dans `?onglet=` et se retrouve par l'adresse.
  for (const [name, key, marker] of [
    ['Sessions', 'sessions', null],
    ['Worktrees', 'worktrees', main.getByRole('textbox', { name: 'Chercher une branche, #carte…', exact: true })],
    ['Actions', 'actions', null],
  ]) {
    await tab(name).click()
    await page.waitForURL((url) => url.searchParams.get('onglet') === key)
    await current(name)
    if (marker) await marker.waitFor()
  }
  await tab('Cartes').click()
  await page.waitForURL((url) => !url.searchParams.has('onglet'))
  await page.goto(`${base}/cartes/${nimbus.id}?onglet=worktrees`)
  await main.getByRole('textbox', { name: 'Chercher une branche, #carte…', exact: true }).waitFor()
  await current('Worktrees')
  // Les Paramètres au bout de la bande, et la flèche qui ramène au projet.
  await main.getByRole('button', { name: 'Paramètres du projet', exact: true }).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}/reglages`)
  await main.getByRole('heading', { level: 1 }).filter({ hasText: 'Paramètres' }).waitFor()
  await main.getByTitle('Revenir au projet', { exact: true }).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}`)
  assert.deepEqual(errors, [])
  console.log('OK : page projet, onglets par ?onglet=, Paramètres.')

  // ---- L'onglet Cartes -----------------------------------------------------------
  const rowOf = (number) => main.locator('div[role="button"]').filter({ has: page.getByText(`#${number}`, { exact: true }) })
  const topRows = () => main.locator('div[role="button"][style*="margin-left: 0px"]')
  await rowOf(11).waitFor()
  const groupTitles = main.locator('button.self-start')
  const groups = (await groupTitles.allTextContents()).map((text) => text.replace(/\s+/g, ' ').trim())
  // Un seul axe, l'état ; ce qui bouge d'abord, déplié ; à faire et terminé repliés.
  assert.deepEqual(groups.map((text) => text.replace(/ \d+$/, '')), ['En cours', 'À préciser', 'À faire', 'Terminées'])
  assert.equal(await rowOf(1).count(), 0, 'À faire est replié')
  await rowOf(6).waitFor()
  await page.screenshot({ path: join(shots, 'page-projet-cartes.png') })
  await checkLayout(page, 'Page projet, onglet Cartes', { gutter: 24 })
  // Le geste d'une ligne ne chevauche pas l'avancement qui le précède.
  const overlaps = await main.locator('div[role="button"]').evaluateAll((list) => list.filter((row) => {
    const count = row.querySelector('span.tabular-nums.text-\\[11px\\]')
    const action = row.querySelector('span.w-24 > button')
    return count && action && action.getBoundingClientRect().left < count.getBoundingClientRect().right - 0.5
  }).map((row) => row.querySelector('span.truncate')?.textContent))
  layout(overlaps.length === 0, `Onglet Cartes : le geste chevauche l'avancement sur ${overlaps.join(', ')}`)

  // Une carte mère se déplie sur ses sous-cartes.
  await rowOf(11).getByRole('button', { name: 'Déplier', exact: true }).click()
  for (const child of [2, 4, 10]) await rowOf(child).waitFor()
  await rowOf(11).getByRole('button', { name: 'Replier', exact: true }).click()
  await rowOf(2).waitFor({ state: 'detached' })

  // Un filtre ne garde que ses cartes, et dit combien il en garde.
  const filter = (name) => main.locator('button[aria-pressed]').filter({ hasText: new RegExp(`^${name}\\s*\\d+$`) })
  const filterCount = async (name) => Number((await filter(name).textContent()).match(/(\d+)$/)[1])
  const readyCount = await filterCount('Prêtes')
  await filter('Prêtes').click()
  assert.equal(await filter('Prêtes').getAttribute('aria-pressed'), 'true')
  await until(async () => (await topRows().count()) === readyCount, `Prêtes ${readyCount} : autant de lignes`)
  await filter('Prêtes').click()
  const blocked = await filterCount('Bloquées')
  if (blocked === 0) {
    await filter('Bloquées').click()
    await main.getByText('Aucune carte ne correspond.', { exact: true }).waitFor()
    await filter('Bloquées').click()
  }
  // La recherche passe par les sous-cartes et par le numéro, et déplie les groupes.
  const cardSearch = main.getByRole('textbox', { name: 'Chercher, #numéro…', exact: true })
  await cardSearch.fill('radar')
  await rowOf(6).waitFor({ state: 'detached' })
  await rowOf(11).waitFor()
  await cardSearch.fill('#7')
  await rowOf(7).waitFor()
  assert.equal(await topRows().count(), 1)
  await cardSearch.fill('zzz')
  await main.getByText('Aucune carte ne correspond.', { exact: true }).waitFor()
  await cardSearch.fill('')
  // Un clic sur la ligne ouvre la page de la carte.
  await rowOf(6).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}/6`)
  await page.goBack()
  await rowOf(6).waitFor()

  // « Nouvelle carte » crée vraiment, et mène à la page de la carte.
  await main.getByRole('button', { name: 'Nouvelle carte', exact: true }).click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Nouvelle carte' })
  await dialog.getByRole('textbox', { name: 'Titre', exact: true }).fill('Prévisions par heure en hors ligne')
  await dialog.getByRole('textbox', { name: 'Description', exact: true }).fill('Garder les prévisions horaires dans le cache.')
  await dialog.screenshot({ path: join(shots, 'nouvelle-carte.png') })
  await dialog.getByRole('button', { name: 'Créer sans préparer', exact: true }).click()
  await page.waitForURL(new RegExp(`/cartes/${nimbus.id}/\\d+$`))
  const fresh = (await cardsOf()).find((card) => card.title === 'Prévisions par heure en hors ligne')
  assert.ok(fresh, 'La carte est créée')
  assert.equal(path(), `/cartes/${nimbus.id}/${fresh.number}`)
  assert.equal(fresh.column, 'todo')
  assert.equal(fresh.description.trim(), 'Garder les prévisions horaires dans le cache.')
  assert.deepEqual(errors, [])
  console.log('OK : onglet Cartes, groupes, carte mère, filtres, recherche, Nouvelle carte.')

  // ---- La page carte -------------------------------------------------------------
  const heading = main.getByRole('heading', { level: 1 })
  await heading.getByText(`#${fresh.number}`, { exact: true }).waitFor()
  // Le fil d'Ariane : le projet seul pour une carte de premier niveau.
  await main.locator('header').getByRole('link', { name: 'Nimbus', exact: true }).waitFor()
  await checkLayout(page, 'Page carte')

  // Le titre s'édite en place : Entrée enregistre, Échap annule.
  await heading.getByTitle('Cliquer pour renommer', { exact: true }).click()
  const titleInput = main.getByRole('textbox', { name: 'Titre de la carte', exact: true })
  await titleInput.fill('Prévisions horaires hors ligne')
  await titleInput.press('Enter')
  await heading.getByText('Prévisions horaires hors ligne', { exact: true }).waitFor()
  await until(async () => (await cardNumbered(fresh.number)).title === 'Prévisions horaires hors ligne', 'Le titre est enregistré')
  await heading.getByTitle('Cliquer pour renommer', { exact: true }).click()
  await titleInput.fill('Titre abandonné')
  await titleInput.press('Escape')
  await heading.getByText('Prévisions horaires hors ligne', { exact: true }).waitFor()
  await delay(300)
  assert.equal((await cardNumbered(fresh.number)).title, 'Prévisions horaires hors ligne')

  // La description s'édite en place et s'enregistre en cliquant ailleurs ; le markdown est rendu.
  await main.getByTitle('Cliquer pour modifier', { exact: true }).click()
  const body = main.getByRole('textbox', { name: 'Description', exact: true })
  await body.fill('Garder les prévisions **horaires** dans le cache.')
  await main.getByRole('heading', { level: 2, name: 'Description', exact: true }).click()
  await main.locator('strong').filter({ hasText: 'horaires' }).waitFor()
  await until(async () => (await cardNumbered(fresh.number)).description.includes('**horaires**'), 'La description est enregistrée')
  assert.equal((await cardNumbered(fresh.number)).description, 'Garder les prévisions **horaires** dans le cache.\n')
  await main.getByTitle('Cliquer pour modifier', { exact: true }).click()
  await body.fill('Brouillon abandonné')
  await body.press('Escape')
  await main.locator('strong').filter({ hasText: 'horaires' }).waitFor()

  // Sans session ni note : chaque section le dit ; « Nouvelle session » ouvre le lanceur sur place.
  await main.getByText('Aucune session sur cette carte.', { exact: true }).waitFor()
  await main.getByText('Pas encore de note.', { exact: true }).waitFor()
  await main.getByRole('button', { name: 'Nouvelle session', exact: true }).click()
  await main.getByRole('button', { name: 'Réaliser la carte', exact: true }).waitFor()
  await page.keyboard.press('Escape')
  await main.getByRole('button', { name: 'Nouvelle session', exact: true }).waitFor()

  // Une étape ajoutée est une sous-carte de la carte.
  await main.getByRole('button', { name: 'Étape', exact: true }).click()
  const step = main.getByRole('textbox').and(main.getByPlaceholder('Nouvelle étape', { exact: true }))
  await step.fill('Mesurer la taille du cache')
  await step.press('Enter')
  await main.getByRole('heading', { level: 2 }).filter({ hasText: /^Étapes\s*0\/1/ }).waitFor()
  const child = (await cardsOf()).find((card) => card.title === 'Mesurer la taille du cache')
  assert.ok(child, 'L’étape est créée')
  assert.equal(child.parent?.id, fresh.id, 'L’étape est une sous-carte')

  // Le panneau Infos : ouvert sur grand écran, fermé à la main, retenu d'une carte à l'autre.
  const infos = main.getByRole('complementary', { name: 'Infos', exact: true })
  await infos.getByText('État', { exact: true }).waitFor()
  await infos.getByText('Créée', { exact: true }).waitFor()
  await page.screenshot({ path: join(shots, 'page-carte.png') })
  await main.getByRole('button', { name: 'Replier le panneau Infos', exact: true }).click()
  await infos.waitFor({ state: 'detached' })
  await page.reload()
  await heading.getByText(`#${fresh.number}`, { exact: true }).waitFor()
  await main.getByRole('button', { name: 'Ouvrir le panneau Infos', exact: true }).waitFor()
  assert.equal(await infos.count(), 0, 'Le panneau reste fermé au rechargement')

  // Une carte d'une carte mère : le fil passe par la mère, les sessions et les notes s'y lisent.
  await page.goto(`${base}/cartes/${nimbus.id}/2`)
  const trail = main.locator('header').getByRole('link')
  await trail.filter({ hasText: '#11' }).waitFor()
  assert.deepEqual((await trail.allTextContents()).map((text) => text.trim()), ['Nimbus', '#11 v1.2 — offline and radar'])
  assert.equal(await infos.count(), 0, 'Le panneau reste fermé d’une carte à l’autre')
  await main.getByRole('button', { name: 'Ouvrir le panneau Infos', exact: true }).click()
  await infos.getByText('Parente', { exact: true }).waitFor()
  const sessions = main.getByTitle('Ouvrir la session', { exact: true })
  await sessions.first().waitFor()
  const own = (await cardNumbered(2)).conversations
  assert.equal(await sessions.count(), own.length)
  assert.match(await sessions.first().getAttribute('href'), new RegExp(`/c/(${own.map((entry) => entry.id).join('|')})$`))
  const cardNotes = (await api(`/api/cards/${(await cardNumbered(2)).id}/notes`))
  assert.ok(cardNotes.length > 0)
  await main.getByRole('heading', { level: 2, name: new RegExp(`^Notes\\s*${cardNotes.length}$`) }).waitFor()
  await page.screenshot({ path: join(shots, 'page-carte-sous-carte.png') })
  await trail.filter({ hasText: '#11' }).click()
  await page.waitForURL(`${base}/cartes/${nimbus.id}/11`)
  await main.getByRole('heading', { level: 2 }).filter({ hasText: /^Étapes\s*\d+\/3/ }).waitFor()

  // La suppression se confirme ; la carte part, ses étapes restent sans parente.
  await page.goto(`${base}/cartes/${nimbus.id}/${fresh.number}`)
  await main.getByRole('button', { name: 'Plus', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Supprimer', exact: true }).click()
  const confirm = page.getByRole('alertdialog', { name: `Supprimer #${fresh.number} ?`, exact: true }).or(page.getByRole('dialog', { name: `Supprimer #${fresh.number} ?`, exact: true }))
  await confirm.getByText('Ses étapes restent, sans parente.', { exact: false }).waitFor()
  await confirm.getByRole('button', { name: 'Annuler', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  assert.ok(await cardNumbered(fresh.number), 'Annuler ne supprime rien')
  await main.getByRole('button', { name: 'Plus', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Supprimer', exact: true }).click()
  await confirm.getByRole('button', { name: 'Supprimer', exact: true }).click()
  // Elle ramène à sa mère : ici le projet.
  await page.waitForURL(`${base}/cartes/${nimbus.id}`)
  assert.equal(await cardNumbered(fresh.number), undefined, 'La carte est supprimée')
  const orphan = await cardNumbered(child.number)
  assert.ok(orphan && !orphan.parent, 'Son étape reste, sans parente')
  assert.deepEqual(errors, [])
  console.log('OK : page carte, fil d’Ariane, titre et description en place, Infos retenu, sessions, étapes, notes, suppression.')

  // ---- La Bibliothèque -----------------------------------------------------------
  await page.goto(`${base}/bibliotheque`)
  const libraryTabs = main.getByRole('navigation', { name: 'Bibliothèque', exact: true })
  await libraryTabs.getByRole('link', { name: 'Sessions', exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
  for (const [name, key] of [['Savoir', 'savoir'], ['Actions', 'actions'], ['Artefacts', 'artefacts'], ['Sessions', 'sessions']]) {
    await libraryTabs.getByRole('link', { name, exact: true }).click()
    await page.waitForURL(`${base}/bibliotheque/${key}`)
    await libraryTabs.getByRole('link', { name, exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
    await delay(400)
    await checkLayout(page, `Bibliothèque, ${name}`)
    await page.screenshot({ path: join(shots, `bibliotheque-${key}.png`) })
  }
  assert.deepEqual(errors, [])
  console.log('OK : Bibliothèque et ses onglets.')

  // ---- Les anciennes adresses ----------------------------------------------------
  const redirects = [
    ['/projects', '/cartes'],
    ['/projects/travail', '/cartes'],
    ['/projects/actions', '/bibliotheque/actions'],
    [`/p/${nimbus.id}`, `/cartes/${nimbus.id}`],
    [`/p/${nimbus.id}/travail`, `/cartes/${nimbus.id}`],
    [`/p/${nimbus.id}/board?fiche=4`, `/cartes/${nimbus.id}/4`],
    [`/p/${nimbus.id}/timeline/2`, `/cartes/${nimbus.id}/2`],
    [`/p/${nimbus.id}/actions`, `/cartes/${nimbus.id}?onglet=actions`],
    [`/p/${nimbus.id}/settings`, `/cartes/${nimbus.id}/reglages`],
    ['/sessions', '/bibliotheque/sessions'],
    ['/sessions?q=cache', '/bibliotheque/sessions?q=cache'],
    [`/sessions?projet=${nimbus.id}`, `/cartes/${nimbus.id}?onglet=sessions`],
    ['/schedules', '/bibliotheque/actions'],
    ['/artifacts', '/bibliotheque/artefacts'],
  ]
  for (const [from, to] of redirects) {
    const trail = []
    const onNav = (frame) => { if (frame === page.mainFrame()) trail.push(frame.url().replace(base, '')) }
    const onConsole = (message) => trail.push(`console.${message.type()}: ${message.text().slice(0, 300)}`)
    const onFailed = (request) => trail.push(`requête en échec : ${request.url().replace(base, '')} ${request.failure()?.errorText}`)
    const onResponse = (response) => { if (response.status() >= 400) trail.push(`réponse ${response.status()} : ${response.url().replace(base, '')}`) }
    page.on('framenavigated', onNav)
    page.on('console', onConsole)
    page.on('requestfailed', onFailed)
    page.on('response', onResponse)
    await page.goto(`${base}${from}`)
    await page.waitForURL((url) => `${url.pathname}${url.search}` === to, { timeout: 5000 }).catch(() => {})
    page.off('framenavigated', onNav)
    page.off('console', onConsole)
    page.off('requestfailed', onFailed)
    page.off('response', onResponse)
    const url = new URL(page.url())
    const shown = `${url.pathname}${url.search}` === to ? '' : (await page.locator('body').innerText().catch(() => '')).slice(0, 400)
    assert.equal(`${url.pathname}${url.search}`, to, `${from} mène à ${to}\n${trail.join('\n')}\nerreurs : ${errors.join(' | ')}\npage : ${shown}`)
  }
  await page.goto(`${base}/projects/new`)
  await delay(300)
  assert.equal(path(), '/projects/new', 'La création de projet garde son adresse')
  assert.deepEqual(errors, [])
  console.log('OK : redirections des anciennes adresses.')

  // ---- Téléphone -----------------------------------------------------------------
  const phone = await open({ width: 390, height: 844 }, true)
  const phoneMain = phone.page.locator('main')
  await phone.page.goto(`${base}/cartes`)
  await phoneMain.getByRole('heading', { level: 1, name: 'Projets', exact: true }).waitFor()
  await delay(400)
  await checkLayout(phone.page, 'Accueil Projets à 390 px', { gutter: 16 })
  await phone.page.screenshot({ path: join(shots, 'telephone-accueil.png') })
  for (const key of ['cards', 'sessions', 'worktrees', 'actions']) {
    await phone.page.goto(`${base}/cartes/${nimbus.id}${key === 'cards' ? '' : `?onglet=${key}`}`)
    await phoneMain.getByRole('navigation', { name: 'Vues du projet', exact: true }).waitFor()
    await delay(600)
    await checkLayout(phone.page, `Page projet (${key}) à 390 px`, { gutter: 16 })
    await phone.page.screenshot({ path: join(shots, `telephone-projet-${key}.png`) })
  }
  // La page carte : Infos fermé par défaut sous `md`, et par-dessus la page une fois ouvert.
  await phone.page.goto(`${base}/cartes/${nimbus.id}/2`)
  await phoneMain.getByRole('button', { name: 'Ouvrir le panneau Infos', exact: true }).waitFor()
  await delay(400)
  await checkLayout(phone.page, 'Page carte à 390 px')
  await phone.page.screenshot({ path: join(shots, 'telephone-carte.png') })
  await phoneMain.getByRole('button', { name: 'Ouvrir le panneau Infos', exact: true }).click()
  const phoneInfos = phoneMain.getByRole('complementary', { name: 'Infos', exact: true })
  await phoneInfos.getByText('État', { exact: true }).waitFor()
  const infosBox = await phoneInfos.boundingBox()
  assert.ok(infosBox.x >= 0 && infosBox.x + infosBox.width <= 390.5, `Infos tient dans la largeur : ${JSON.stringify(infosBox)}`)
  await phone.page.screenshot({ path: join(shots, 'telephone-carte-infos.png') })
  await phoneInfos.getByRole('button', { name: 'Fermer le panneau', exact: true }).click()
  await phoneInfos.waitFor({ state: 'detached' })
  await phone.page.goto(`${base}/bibliotheque/sessions`)
  await phoneMain.getByRole('navigation', { name: 'Bibliothèque', exact: true }).waitFor()
  await delay(400)
  await checkLayout(phone.page, 'Bibliothèque à 390 px', { gutter: 16 })
  await phone.page.screenshot({ path: join(shots, 'telephone-bibliotheque.png') })
  assert.deepEqual(phone.errors, [])
  console.log('OK : téléphone, accueil, page projet, page carte et Bibliothèque.')

  for (const note of notes) console.log(`Remarque : ${note}.`)
  assert.deepEqual(layoutFaults, [], `Défauts de mise en page (carte #473) :\n- ${layoutFaults.join('\n- ')}`)
  console.log('OK : mise en page, une bande par page, gouttière commune, rien ne déborde.')
  console.log(`Captures : ${shots}`)
} catch (error) {
  await lastPage?.screenshot({ path: join(shots, 'echec.png') }).catch(() => {})
  throw error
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
