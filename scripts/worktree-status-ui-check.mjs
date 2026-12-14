import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './checks/browser.mjs'
import { removeOnExit } from './checks/cleanup.mjs'

// L'état des worktrees sur la démo : vrai serveur, vrai git, base temporaire.
// La démo porte deux arbres créés par Solera (« offline cache », non commité ; « radar
// prefetch », commité non fusionné) ; on y ajoute au shell deux arbres fusionnés et un
// arbre introuvable, comme les agents en laissent derrière eux. On vérifie les états
// calculés par l'API, l'onglet Worktrees de la page projet (groupes, filtres, recherche,
// menu, nettoyage d'un arbre livré et son refus quand l'arbre a bougé), l'arbre d'une
// carte dans le panneau Infos de sa page, et l'onglet au téléphone.
const root = fileURLToPath(new URL('../', import.meta.url))
const serverDir = join(root, 'apps/server')
const webDir = join(root, 'apps/web')
const data = removeOnExit(await mkdtemp(join(tmpdir(), 'solera-worktree-check-')))
// Les captures restent après la suite, à côté de la base temporaire et non dedans.
const shots = join(tmpdir(), 'solera-worktrees-shots')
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
  for (let i = 0; i < 300; i++) {
    if (child.exitCode !== null) throw new Error(child.diagnostics)
    if (await fetch(url).then((response) => response.ok).catch(() => false)) return
    await delay(100)
  }
  throw new Error(`Server did not start: ${child.diagnostics}`)
}

try {
  await mkdir(shots, { recursive: true })
  const apiPort = await freePort()
  const webPort = await freePort()
  const config = join(data, 'config.toml')
  await writeFile(config, '[agents.claude]\nenabled = false\n[agents.codex]\nenabled = false\n')
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Alex Demo',
    GIT_AUTHOR_EMAIL: 'alex@example.test',
    GIT_COMMITTER_NAME: 'Alex Demo',
    GIT_COMMITTER_EMAIL: 'alex@example.test',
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

  // Deux arbres de plus, créés au shell comme le font les agents : l'un fusionné par
  // squash (à nettoyer), l'autre dont le dossier a disparu (introuvable).
  const repoRoot = join(data, 'data', 'demo', 'nimbus')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, stdio: 'pipe' }).toString().trim()
  const squashed = join(data, 'external', 'nimbus-squashed')
  git(repoRoot, 'worktree', 'add', '-b', 'fix/squashed-typo', squashed, 'main')
  await writeFile(join(squashed, 'TYPO.md'), 'fixed\n')
  git(squashed, 'add', '-A')
  git(squashed, 'commit', '-m', 'Fix a typo')
  git(repoRoot, 'merge', '--squash', 'fix/squashed-typo')
  git(repoRoot, 'commit', '-m', 'Fix a typo (squashed)')
  // Un second arbre fusionné, par une vraie fusion.
  const docs = join(data, 'external', 'nimbus-docs')
  git(repoRoot, 'worktree', 'add', '-b', 'docs/readme', docs, 'main')
  await writeFile(join(docs, 'NOTES.md'), 'notes\n')
  git(docs, 'add', '-A')
  git(docs, 'commit', '-m', 'Add notes')
  git(repoRoot, 'merge', '--no-ff', 'docs/readme', '-m', 'Merge docs/readme')
  const gone = join(data, 'external', 'nimbus-gone')
  git(repoRoot, 'worktree', 'add', '-b', 'feat/gone', gone, 'main')
  await rm(gone, { recursive: true, force: true })

  browser = await launchBrowser()

  const session = async (viewport, mobile) => {
    const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile, locale: 'fr-FR', serviceWorkers: 'block' })
    await context.addInitScript(() => localStorage.setItem('solera.locale', 'fr'))
    const login = await context.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })
    assert.ok(login.ok())
    const projects = await (await context.request.get(`${base}/api/projects`)).json()
    const project = projects.find((entry) => entry.name === 'Nimbus')
    const status = await (await context.request.get(`${base}/api/projects/${project.id}/worktrees/status`)).json()
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    return { context, page, errors, project, status }
  }

  // L'API : chaque état représenté, l'arbre principal exclu.
  const desktop = await session({ width: 1440, height: 900 }, false)
  const states = Object.fromEntries(desktop.status.worktrees.map((tree) => [tree.name, tree.state]))
  assert.deepEqual(states, {
    'docs/readme': 'merged',
    'feat/gone': 'missing',
    'feat/offline-cache': 'dirty',
    'feat/radar-prefetch': 'unmerged',
    'fix/squashed-typo': 'merged',
  })
  assert.equal(desktop.status.base, 'main')
  assert.ok(desktop.status.worktrees.find((tree) => tree.name === 'fix/squashed-typo').external)
  assert.ok(desktop.status.worktrees.find((tree) => tree.name === 'feat/offline-cache').conversations.length > 0)
  console.log('OK : états calculés sur la démo.')

  const { page, errors, project } = desktop
  const tab = `${base}/cartes/${project.id}?onglet=worktrees`
  // Une ligne d'arbre : la seule à porter le nom de sa branche en police fixe.
  const rowOf = (name) => page.locator('div[class~="group/row"]').filter({ has: page.getByText(name, { exact: true }) })
  // Un titre de groupe et un filtre portent parfois le même mot : le filtre a `aria-pressed`.
  const group = (title) => page.locator('button:not([aria-pressed])').filter({ hasText: new RegExp(`^${title}\\s*\\d+$`) })
  const label = (locator) => locator.evaluate((node) => node.textContent.replace(/\s+/g, ' ').trim())

  // L'onglet Worktrees : ce qui demande de l'attention déplié, le fusionné replié.
  await page.goto(tab)
  await page.getByRole('navigation', { name: 'Vues du projet', exact: true }).getByRole('button', { name: 'Worktrees', exact: true }).and(page.locator('[aria-current="page"]')).waitFor()
  await rowOf('feat/offline-cache').waitFor()
  assert.equal(await label(group('Non commité')), 'Non commité 1')
  assert.equal(await label(group('Commits hors base')), 'Commits hors base 1')
  assert.equal(await label(group('Introuvables ou illisibles')), 'Introuvables ou illisibles 1')
  assert.equal(await label(group('Fusionnés ou vides, à nettoyer')), 'Fusionnés ou vides, à nettoyer 2')
  assert.equal(await rowOf('docs/readme').count(), 0, 'Le groupe fusionné est replié')
  // Chaque ligne dit son état git et sa carte.
  const offline = rowOf('feat/offline-cache')
  await offline.getByText(/^\d+ fichiers? non commités?$/).waitFor()
  await offline.getByRole('link', { name: /^#\d+$/ }).waitFor()
  await rowOf('feat/radar-prefetch').getByText(/^\d+ commits? hors base, sans PR$/).waitFor()
  await rowOf('feat/gone').getByText('introuvable', { exact: true }).waitFor()
  await rowOf('feat/gone').getByText('sans carte', { exact: true }).waitFor()
  await page.screenshot({ path: join(shots, 'worktrees-tab-desktop.png') })

  // Les filtres portent leur compte et ne gardent que leurs lignes ; la recherche aussi,
  // et elles déplient le groupe replié.
  const filter = (name) => page.locator('button[aria-pressed]').filter({ hasText: new RegExp(`^${name}\\s*\\d+$`) })
  assert.equal(await label(filter('Non commité')), 'Non commité 1')
  assert.equal(await label(filter('À nettoyer')), 'À nettoyer 2')
  await filter('Non commité').click()
  await rowOf('feat/radar-prefetch').waitFor({ state: 'detached' })
  assert.equal(await page.locator('div[class~="group/row"]').count(), 1)
  await filter('Non commité').click()
  await filter('À nettoyer').click()
  await rowOf('docs/readme').waitFor()
  await rowOf('fix/squashed-typo').waitFor()
  assert.equal(await page.locator('div[class~="group/row"]').count(), 2)
  await filter('À nettoyer').click()
  const search = page.getByRole('textbox', { name: 'Chercher une branche, #carte…', exact: true })
  await search.fill('radar')
  await rowOf('feat/offline-cache').waitFor({ state: 'detached' })
  assert.equal(await page.locator('div[class~="group/row"]').count(), 1)
  await search.fill('zzz')
  await page.getByText('Aucun worktree ne correspond.', { exact: true }).waitFor()
  await search.fill('')

  // Le ⋯ d'un arbre non commité : reprendre, lancer, aller à la carte ; pas de nettoyage,
  // réservé à un arbre livré.
  await offline.hover()
  await offline.getByRole('button', { name: 'Actions sur feat/offline-cache', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Reprendre la dernière session', exact: true }).waitFor()
  await page.getByRole('menuitem', { name: 'Nouvelle session dans cet arbre', exact: true }).waitFor()
  await page.getByRole('menuitem', { name: /^Ouvrir la carte #\d+$/ }).waitFor()
  assert.equal(await page.getByRole('menuitem', { name: 'Nettoyer l\'arbre et sa branche', exact: true }).count(), 0)
  await page.keyboard.press('Escape')
  assert.deepEqual(errors, [])
  console.log('OK : onglet Worktrees, groupes, états, filtres, recherche et menu.')

  // Nettoyer un arbre livré, créé par Solera et fusionné. Le serveur relit l'arbre et
  // refuse s'il a bougé depuis qu'on l'a proposé : l'erreur reste dans la confirmation.
  // Deux arbres : l'un bouge entre la proposition et la confirmation, l'autre part.
  const mergedTree = async (name) => {
    const tree = await (await page.request.post(`${base}/api/projects/${project.id}/worktrees`, { data: { name, baseRef: 'main' } })).json()
    assert.ok(tree.path, JSON.stringify(tree))
    await writeFile(join(tree.path, `${name.replace('/', '-')}.md`), 'merged\n')
    git(tree.path, 'add', '-A')
    git(tree.path, 'commit', '-m', `Work on ${name}`)
    git(repoRoot, 'merge', '--no-ff', name, '-m', `Merge ${name}`)
    return tree
  }
  const late = await mergedTree('fix/solera-late')
  const created = await mergedTree('fix/solera-merged')
  await page.reload()
  await group('Fusionnés ou vides, à nettoyer').click()
  const openClean = async (name) => {
    const row = rowOf(name)
    await row.hover()
    await row.getByRole('button', { name: `Actions sur ${name}`, exact: true }).click()
    await page.getByRole('menuitem', { name: 'Nettoyer l\'arbre et sa branche', exact: true }).click()
    const dialog = page.getByRole('alertdialog', { name: `Nettoyer ${name} ?`, exact: true }).or(page.getByRole('dialog', { name: `Nettoyer ${name} ?`, exact: true }))
    await dialog.waitFor()
    return dialog
  }
  let confirm = await openClean('fix/solera-late')
  await writeFile(join(late.path, 'LATE.md'), 'late\n')
  await confirm.getByRole('button', { name: 'Nettoyer', exact: true }).click()
  await confirm.locator('p.text-critical').waitFor()
  assert.ok(existsSync(late.path), 'Un arbre qui a bougé reste en place')
  await page.screenshot({ path: join(shots, 'worktrees-clean-refused.png') })
  await confirm.getByRole('button', { name: 'Annuler', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  // La liste relue le range dans le non commité.
  await group('Non commité').filter({ hasText: /\s2$/ }).waitFor()

  confirm = await openClean('fix/solera-merged')
  assert.equal(await confirm.locator('p.text-critical').count(), 0, 'L’erreur d’un autre arbre est oubliée')
  await confirm.getByRole('button', { name: 'Nettoyer', exact: true }).click()
  await confirm.waitFor({ state: 'hidden' })
  await rowOf('fix/solera-merged').waitFor({ state: 'detached' })
  assert.ok(!existsSync(created.path), 'Le dossier est retiré')
  assert.equal(git(repoRoot, 'branch', '--list', 'fix/solera-merged'), '', 'Sa branche est supprimée')
  assert.ok(existsSync(docs), 'Les autres arbres restent')
  assert.deepEqual(errors, [])
  console.log('OK : nettoyer un arbre livré, refusé s’il a bougé, puis fait.')

  // La page carte dit l'arbre de sa carte dans le panneau Infos ; le lien de la ligne y mène.
  await page.goto(tab)
  await offline.getByRole('link', { name: /^#\d+$/ }).click()
  await page.waitForURL(/\/cartes\/[^/]+\/\d+$/)
  const infos = page.getByRole('complementary', { name: 'Infos', exact: true })
  await infos.getByText('feat/offline-cache', { exact: true }).waitFor()
  await infos.getByText(/^\d+ non commités?( · |$)/).waitFor()
  await infos.screenshot({ path: join(shots, 'card-infos-branch.png') })
  assert.deepEqual(errors, [])
  console.log('OK : l’arbre d’une carte sur sa page.')

  // Téléphone : l'onglet tient dans la largeur, rien ne déborde.
  const phone = await session({ width: 390, height: 844 }, true)
  await phone.page.goto(`${base}/cartes/${project.id}?onglet=worktrees`)
  await phone.page.getByText('feat/offline-cache', { exact: true }).waitFor()
  await delay(600)
  const overflow = await phone.page.evaluate(() => [...document.querySelectorAll('div[class~="group/row"]')].filter((row) => row.getBoundingClientRect().right > innerWidth + 0.5).length)
  assert.equal(overflow, 0, 'Une ligne d’arbre déborde au téléphone')
  assert.ok(await phone.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Pas de défilement horizontal au téléphone')
  await phone.page.screenshot({ path: join(shots, 'worktrees-tab-phone.png') })
  assert.deepEqual(phone.errors, [])
  console.log('OK : onglet Worktrees au téléphone.')
  console.log(`Captures : ${shots}`)
} finally {
  await browser?.close()
  for (const child of processes) child.kill('SIGTERM')
  await delay(200)
  await rm(data, { recursive: true, force: true })
}
