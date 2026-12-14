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

// L'Activité de la colonne (ce qui t'attend, puis ce qui tourne) et sa modale « Activité
// globale », puis ce que fait une session en ce moment (#452) dans la ligne de sa carte et
// sur la page carte. Vrais composants et vraie API, dans une base temporaire ; les listes
// et le socket sont simulés pour pousser les statuts. Aucun CLI n'est activé.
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
  await Promise.all([ready(`http://127.0.0.1:${apiPort}/api/health`, server), ready(base, vite)])
  const seed = run(['--import', 'tsx', 'src/cli/demo-seed.ts'], serverDir, env)
  const [seedCode] = await once(seed, 'exit')
  assert.equal(seedCode, 0, seed.diagnostics)

  browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1440, height: 1100 }, locale: 'fr-FR', colorScheme: 'dark', serviceWorkers: 'block' })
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
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const shots = join(root, 'docs/audits/2026-10-07-activity')
  await mkdir(shots, { recursive: true })
  const atlas = projects.find((entry) => entry.name === 'Atlas API')
  const docs = projects.find((entry) => entry.name === 'Docs')
  const extraProject = { ...project, id: 'extra-project', name: 'Autre projet' }
  const fixtures = [
    { id: 'activity-a', projectId: project.id, title: 'Compiler la nouvelle interface', status: 'running' },
    { id: 'activity-b', projectId: project.id, title: 'Valider les migrations', status: 'awaiting_input' },
    { id: 'activity-c', projectId: atlas.id, title: 'Optimiser les requêtes', status: 'running' },
    { id: 'activity-d', projectId: atlas.id, title: 'Attendre le choix utilisateur', status: 'awaiting_input' },
    { id: 'activity-e', projectId: docs.id, title: 'Documenter les endpoints et revoir les exemples après les retours de l’équipe', status: 'running' },
    { id: 'activity-f', projectId: extraProject.id, title: 'Surveiller le build', status: 'running' },
    { id: 'activity-g', projectId: project.id, title: 'Relire les migrations SQLite', status: 'running' },
    { id: 'activity-h', projectId: atlas.id, title: 'Mesurer le temps de réponse', status: 'running' },
    { id: 'activity-i', projectId: docs.id, title: 'Reprendre la page Principes', status: 'running' },
  ].map((entry) => ({ ...hero, archivedAt: null, lastNotableSeq: 5, lastReadSeq: 0, ...entry }))
  await page.route('**/api/projects', async (route) => route.fulfill({ json: [...projects, extraProject] }))
  await page.route('**/api/conversations', async (route) => route.fulfill({ json: fixtures }))
  let socket
  await page.routeWebSocket('**/api/ws', (ws) => {
    socket = ws
    ws.onMessage((raw) => { if (JSON.parse(String(raw)).t === 'ping') ws.send(JSON.stringify({ t: 'pong' })) })
  })
  const pushStatus = (id, status, background = 0) => socket.send(JSON.stringify({ t: 'status', conversationId: id, status, background, warm: true, loops: 0, lastNotableSeq: 5, metrics: hero.metrics }))
  // Une page neutre, qui a sa propre bande : la colonne seule nous intéresse ici.
  await page.goto(`${base}/services`)
  const activity = page.getByRole('group', { name: 'Suivi des conversations', exact: true })
  const header = activity.getByRole('button', { name: /^Activité/ })
  await header.waitFor()
  // L'en-tête porte les deux compteurs : ambre ce qui t'attend, accent ce qui tourne.
  await activity.getByRole('button', { name: 'Activité 2 pour toi 7 en cours', exact: true }).waitFor()
  // Le bloc tient sous le quart de la colonne (#121), le bloc qui défile : à 1100 px de
  // fenêtre, quelques lignes seulement, et le reste compté sur une ligne plutôt que listé.
  // Le nombre exact dépend de la hauteur de la colonne ; la règle, elle, se mesure.
  const lines = await activity.locator('li').count()
  assert.ok(lines >= 3 && lines < 9, `${lines} lignes d'Activité`)
  await activity.getByRole('button', { name: `+ ${9 - lines} sessions`, exact: true }).waitFor()
  const blockBox = await activity.boundingBox()
  const columnHeight = await page.locator('[data-sidebar-scroll]').evaluate((node) => node.clientHeight)
  assert.ok(blockBox.height < columnHeight / 4, `l'Activité fait ${blockBox.height} px sur ${columnHeight}`)
  // Ce qui t'attend précède le travail en cours : les deux fils bloqués d'abord.
  assert.match(await activity.locator('li').first().innerText(), /Valider les migrations|Attendre le choix utilisateur/)
  assert.equal(await activity.getByRole('link').count(), lines - 2)
  await activity.getByRole('link', { name: /Compiler la nouvelle interface/ }).waitFor()
  await page.screenshot({ path: join(shots, 'activity-expanded.png') })

  await header.click()
  const overview = page.getByRole('dialog', { name: 'Activité globale', exact: true })
  const all = overview.getByRole('button', { name: /^Tout / })
  const pressed = () => overview.locator('button[aria-pressed=true]').innerText()
  // Une demande de « Pour toi » est un bouton qui se déplie, pas un lien.
  const requests = overview.locator('li > button[aria-expanded]')
  await overview.waitFor()
  // Quatre filtres qui portent leur compte, plus un filtre par projet.
  await overview.getByRole('button', { name: 'Tout 9', exact: true }).waitFor()
  await overview.getByRole('button', { name: 'Pour toi 2', exact: true }).waitFor()
  await overview.getByRole('button', { name: 'En cours 7', exact: true }).waitFor()
  // Le non-lu est suspendu tant qu'une session produit, et un fil bloqué est dans
  // « Pour toi » et nulle part ailleurs : rien n'est à relire.
  await overview.getByRole('button', { name: 'Non lues 0', exact: true }).waitFor()
  // Elle s'ouvre sur ce qui attend, et non sur l'inventaire.
  assert.match(await pressed(), /^Pour toi/)
  assert.equal(await requests.count(), 2)
  // Plus de lien « Historique de ce qui t'attend » : la page et sa route ont été retirées
  // avec le nettoyage de l'interface (#85).
  // Un clic déplie la demande sur place ; sans demande lisible dans le journal, elle
  // renvoie au fil.
  await requests.first().click()
  await overview.getByText('Cette demande se lit dans le fil.').waitFor()
  await requests.first().click()
  await all.click()
  assert.equal(await overview.getByRole('link').count(), 7)
  assert.equal(await requests.count(), 2)
  // Le projet s'écrit en clair : la place existe, contrairement à la colonne.
  await overview.getByText('Autre projet', { exact: true }).waitFor()
  await page.screenshot({ path: join(shots, 'activity-overview.png') })
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light' })
  await page.screenshot({ path: join(shots, 'activity-overview-light.png') })
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })

  // Une fin de tour fait baisser le compteur, sans faire disparaître la session.
  pushStatus('activity-a', 'running')
  pushStatus('activity-a', 'idle')
  await overview.getByRole('button', { name: 'En cours 6', exact: true }).waitFor()
  await overview.getByRole('link', { name: /Compiler la nouvelle interface.*Tour terminé/ }).waitFor()
  // Le travail en arrière-plan compte même si le tour principal est au repos.
  pushStatus('activity-a', 'idle', 1)
  await overview.getByRole('button', { name: 'En cours 7', exact: true }).waitFor()
  await overview.getByRole('link', { name: /Compiler la nouvelle interface.*En arrière-plan/ }).waitFor()
  pushStatus('activity-a', 'error')
  await overview.getByRole('link', { name: /Compiler la nouvelle interface.*En erreur/ }).waitFor()

  // Les filtres se croisent avec celui du projet.
  await overview.getByRole('button', { name: 'Pour toi 2', exact: true }).click()
  assert.equal(await requests.count(), 2)
  await overview.getByRole('button', { name: 'Tous les projets', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Atlas API', exact: true }).click()
  assert.equal(await requests.count(), 1)
  await all.click()
  assert.equal(await requests.count() + await overview.getByRole('link').count(), 3)
  await overview.getByRole('button', { name: 'Atlas API', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Tous les projets', exact: true }).click()
  assert.equal(await overview.getByRole('link').count(), 7)
  await overview.getByRole('button', { name: 'Fermer', exact: true }).click()

  // Une nouvelle conversation, lancée depuis un autre client, rejoint le total.
  fixtures.push({ ...fixtures[0], id: 'activity-new', title: 'Session démarrée ailleurs', status: 'running' })
  pushStatus('activity-new', 'running')
  await header.click()
  await all.click()
  await overview.getByRole('link', { name: /Session démarrée ailleurs/ }).waitFor()
  await page.keyboard.press('Escape')
  await overview.waitFor({ state: 'hidden' })
  // Le focus revient là où il était parti.
  assert.equal(await header.evaluate((el) => el === document.activeElement), true)

  /*
    Le filtre d'ouverture est le premier groupe non vide, dans l'ordre de ce que les
    groupes réclament. Les trois premières entrées se jouent ici ; la quatrième, « tout »,
    demande que plus rien ne réclame — c'est le dernier cas du fichier.
  */
  const openOn = async () => {
    await header.click()
    await overview.waitFor()
    const label = await pressed()
    await page.keyboard.press('Escape')
    await overview.waitFor({ state: 'hidden' })
    return label
  }
  assert.match(await openOn(), /^Pour toi/)
  // La portée projet ne se retient pas plus que l'onglet : gardée d'une fois sur
  // l'autre, elle ouvrirait « Pour toi 2 » au-dessus d'une liste vide.
  await header.click()
  await overview.getByRole('button', { name: 'Tous les projets', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Docs', exact: true }).click()
  // Docs n'a que des sessions en cours : rien ne t'y attend.
  assert.equal(await requests.count(), 0)
  await page.keyboard.press('Escape')
  await overview.waitFor({ state: 'hidden' })
  await header.click()
  await overview.waitFor()
  assert.match(await pressed(), /^Pour toi/)
  await overview.getByRole('button', { name: 'Tous les projets', exact: true }).waitFor()
  assert.equal(await requests.count(), 2)
  await page.keyboard.press('Escape')
  await overview.waitFor({ state: 'hidden' })
  // Les deux attentes se posent : il ne reste plus qu'à relire.
  pushStatus('activity-b', 'idle')
  pushStatus('activity-d', 'idle')
  assert.match(await openOn(), /^Non lues/)
  // Tout se remet à produire : le non-lu est suspendu, et reste ce qui tourne.
  for (const entry of fixtures) pushStatus(entry.id, 'running')
  assert.match(await openOn(), /^En cours/)

  await page.setViewportSize({ width: 390, height: 844 })
  await page.getByRole('button', { name: 'Ouvrir la navigation', exact: true }).click()
  // Au doigt, l'en-tête seul : ses compteurs disent l'état, la modale porte le reste.
  await header.waitFor()
  assert.equal(await activity.locator('li').count(), 0)
  await page.screenshot({ path: join(shots, 'activity-mobile.png') })
  await header.click()
  await overview.getByRole('link', { name: /Session démarrée ailleurs/ }).waitFor()
  await page.screenshot({ path: join(shots, 'activity-overview-mobile.png') })
  const box = await overview.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await overview.getByRole('button', { name: 'Fermer', exact: true }).click()

  // Au repos **et** tout relu, l'activité le dit explicitement : il faut les deux, une
  // session posée qui n'a pas été lue réclame encore un regard.
  await page.setViewportSize({ width: 1440, height: 1100 })
  for (const entry of fixtures) { entry.status = 'idle'; entry.lastReadSeq = 5 }
  await page.reload()
  await activity.getByText('Aucune session en cours', { exact: true }).waitFor()
  // Et c'est le seul cas où la modale s'ouvre sur « tout » : rien ne réclame.
  await header.click()
  await overview.waitFor()
  assert.match(await pressed(), /^Tout/)
  assert.deepEqual(errors, [])

  /*
    Ce que fait une session en ce moment (#452) : le serveur pousse son dernier outil, et
    la ligne de sa carte (page projet) comme la page carte le lisent. Une page à part, sur
    les vraies listes : seul le socket est simulé, pour pousser statut et activité.
  */
  const cardsOf = await (await context.request.get(`${base}/api/projects/${project.id}/cards`)).json()
  const heroCard = cardsOf.find((card) => card.conversations.some((session) => session.id === hero.id))
  const live = await context.newPage()
  live.on('pageerror', (error) => errors.push(error.message))
  let liveSocket
  await live.routeWebSocket('**/api/ws', (ws) => {
    liveSocket = ws
    ws.onMessage((raw) => { if (JSON.parse(String(raw)).t === 'ping') ws.send(JSON.stringify({ t: 'pong' })) })
  })
  const pushActivity = (activity) => {
    liveSocket.send(JSON.stringify({ t: 'status', conversationId: hero.id, status: 'running', background: 0, warm: true, loops: 0, lastNotableSeq: 5, metrics: hero.metrics }))
    liveSocket.send(JSON.stringify({ t: 'activity', conversationId: hero.id, activity }))
  }
  await live.goto(`${base}/cartes/${project.id}/${heroCard.number}`)
  const heroSession = live.getByTitle('Ouvrir la conversation', { exact: true }).filter({ hasText: hero.title })
  await heroSession.waitFor()
  await delay(300)
  pushActivity({ tool: 'Edit', target: 'forecast-cache.ts', agentType: null, file: 'src/lib/forecast-cache.ts', subagents: 0, at: Date.now() })
  await heroSession.getByText('Edit · forecast-cache.ts', { exact: true }).waitFor()
  await heroSession.getByText('travaille', { exact: true }).waitFor()
  // Un sous-agent se lit à sa sorte et sa consigne ; la fin du tour efface la ligne.
  pushActivity({ tool: 'Agent', target: 'parentId', agentType: 'Explore', file: null, subagents: 1, at: Date.now() })
  await heroSession.getByText('Agent · Explore « parentId »', { exact: true }).waitFor()
  liveSocket.send(JSON.stringify({ t: 'activity', conversationId: hero.id, activity: null }))
  await heroSession.getByText(/^Agent · /).waitFor({ state: 'detached' })

  // La ligne de la carte, dans l'onglet Cartes : sous sa mère, dépliée.
  await live.goto(`${base}/cartes/${project.id}`)
  await delay(300)
  pushActivity({ tool: 'Bash', target: 'pnpm test', agentType: null, file: null, subagents: 0, at: Date.now() })
  const heroRow = live.locator('[role="button"]').filter({ hasText: `#${heroCard.number}` }).filter({ hasText: heroCard.title })
  if (heroCard.parent) {
    const parentRow = live.locator('[role="button"]').filter({ hasText: `#${heroCard.parent.number}` }).filter({ hasText: heroCard.parent.title })
    await parentRow.first().getByRole('button', { name: 'Déplier', exact: true }).click()
  }
  await heroRow.last().getByText('Bash · pnpm test', { exact: true }).waitFor()
  await live.screenshot({ path: join(shots, 'activity-card-row.png') })
  await live.close()
  assert.deepEqual(errors, [])
  console.log('OK : compteurs d’en-tête, lignes sous le quart de la colonne et le reste compté, en-tête seul au doigt, modale ouverte sur le premier groupe non vide puis ses quatre filtres croisés d’un projet, statuts temps réel, fins de tour, arrière-plan, nouvelles sessions et mobile ; activité en direct sur la page carte et la ligne de carte.')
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
