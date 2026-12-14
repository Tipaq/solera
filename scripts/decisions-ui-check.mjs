import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { launchBrowser } from './checks/browser.mjs'
import { removeOnExit } from './checks/cleanup.mjs'
import { writeFakeClaude } from './checks/fake-clis.mjs'
import { mcp, sessionToken } from './checks/mcp.mjs'

// Les décisions de bout en bout, avec les vrais composants et la vraie API, dans une base
// temporaire, sur la page d'un projet (`/cartes/:id`) : une session accordée dépose une
// décision par le vrai serveur MCP ; le toast et la ligne de l'Activité, en tête de la
// colonne, apparaissent sans recharger ; on répond dans le dialogue, la réponse part en
// message et en notes de carte. Un rangement de cartes en attente rejoint l'Activité, une
// décision s'y tranche sur place dans la modale « Activité globale » (#121), et le fil
// garde les deux. La sorte « Décisions » se coupe dans les réglages ; au téléphone, on
// répond depuis le fil. Les sessions tournent sur le faux CLI Claude : il leur donne leur
// jeton MCP, et la réponse remise ne fait que jouer un tour.
const root = fileURLToPath(new URL('../', import.meta.url))
const serverDir = join(root, 'apps/server')
const webDir = join(root, 'apps/web')
const Database = createRequire(join(serverDir, 'package.json'))('better-sqlite3')
const data = removeOnExit(await mkdtemp(join(tmpdir(), 'solera-decisions-check-')))
const shots = join(root, 'docs/audits/2026-10-22-decisions')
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
  await mkdir(shots, { recursive: true })
  const apiPort = await freePort()
  const webPort = await freePort()
  const config = join(data, 'config.toml')
  const fakeClaude = await writeFakeClaude(data)
  await writeFile(config, `[agents.claude]\nbinary = "${fakeClaude}"\n[agents.codex]\nenabled = false\n[agents.opencode]\nenabled = false\n`)
  const env = {
    ...process.env,
    SOLERA_PORT: String(apiPort),
    SOLERA_HOST: '127.0.0.1',
    SOLERA_CONFIG: config,
    SOLERA_DATA_DIR: join(data, 'data'),
    SOLERA_WEB_ROOT: join(data, 'web'),
    FAKE_CLAUDE_LOG: join(data, 'claude.jsonl'),
  }
  const server = run(['--import', 'tsx', 'src/main.ts'], serverDir, env)
  const vite = run([join(webDir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], webDir, env)
  const base = `http://127.0.0.1:${webPort}`
  await Promise.all([ready(`http://127.0.0.1:${apiPort}/api/health`, server), ready(base, vite)])
  const seed = run(['--import', 'tsx', 'src/cli/demo-seed.ts'], serverDir, env)
  const [seedCode] = await once(seed, 'exit')
  assert.equal(seedCode, 0, seed.diagnostics)

  // Une session accordée, rattachée à une carte : la question et la réponse s'y
  // inscrivent aussi en note.
  const db = new Database(join(data, 'data', 'solera.db'))
  const project = db.prepare("SELECT id, owner_id AS ownerId FROM projects WHERE name = 'Nimbus'").get()
  const card = db.prepare('SELECT id FROM cards WHERE project_id = ? AND number = 2').get(project.id)
  const now = Date.now()
  const session = randomUUID()
  const sessionConfig = {
    ...JSON.parse(execFileSync(
      process.execPath,
      ['--import', 'tsx', '-e', "import('@solera/protocol').then((m) => process.stdout.write(JSON.stringify(m.DEFAULT_CLAUDE_CONFIG)))"],
      { cwd: serverDir },
    ).toString()),
    decisions: 'ask', decisionMaxHours: 24,
  }
  db.prepare(
    `INSERT INTO conversations (id, project_id, user_id, title, agent, config, status, card_id, created_at, updated_at)
     VALUES (?, ?, ?, 'Veille des dépendances', 'claude', ?, 'idle', ?, ?, ?)`,
  ).run(session, project.id, project.ownerId, JSON.stringify(sessionConfig), card.id, now, now)
  // Une décision à la fois par session : la troisième vient d'un second fil.
  const writer = randomUUID()
  db.prepare(
    `INSERT INTO conversations (id, project_id, user_id, title, agent, config, status, created_at, updated_at)
     VALUES (?, ?, ?, 'Rédiger la note de version', 'claude', ?, 'idle', ?, ?)`,
  ).run(writer, project.id, project.ownerId, JSON.stringify(sessionConfig), now, now)
  // Par la route MCP, comme le CLI : depuis #365, une ligne écrite à la main dans
  // `agent_requests` n'est plus traitée. Les jetons d'abord, pour que le tour qui les
  // donne soit joué avant que la page s'ouvre.
  await sessionToken(env, session)
  await sessionToken(env, writer)
  const ask = async (payload, from = session) => {
    const result = await mcp(env, from, 'request_decision', payload)
    assert.ok(!result.isError, result.content[0].text)
    return db.prepare("SELECT id FROM agent_requests WHERE conversation_id = ? AND kind = 'request_decision' ORDER BY created_at DESC LIMIT 1")
      .get(from).id
  }

  browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'fr-FR', serviceWorkers: 'block' })
  await context.addInitScript((origin) => {
    if (window !== window.top || location.origin !== origin) return
    localStorage.setItem('solera.locale', 'fr')
  }, new URL(base).origin)
  const login = await context.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })
  assert.ok(login.ok())
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  // Le toast naît d'un `notify` en direct, que le serveur n'envoie qu'aux onglets qui se
  // sont déclarés visibles. Demander avant cette déclaration le perdait, une fois sur
  // quelques-unes en CI (#268) : on attend que la page l'ait envoyée. Seule la dernière
  // connexion compte : si Vite recharge la page (dépendances réoptimisées au premier
  // chargement), la déclaration de l'ancienne ne vaut plus rien.
  let declaredVisible = false
  page.on('websocket', (socket) => {
    declaredVisible = false
    socket.on('framesent', ({ payload }) => {
      if (typeof payload === 'string' && payload.includes('"t":"presence"') && payload.includes('"visible":true')) declaredVisible = true
    })
  })
  await page.goto(`${base}/cartes/${project.id}`)
  await page.waitForLoadState('networkidle')
  await page.getByRole('group', { name: 'Suivi des conversations', exact: true }).waitFor()
  // Ce qui t'attend est en tête de l'Activité (#121) : plus de section à part.
  const section = page.getByRole('group', { name: 'Suivi des conversations', exact: true })
  assert.equal(await page.getByRole('region', { name: 'À décider' }).count(), 0)
  assert.equal(await section.getByRole('button', { name: /Monter vite/ }).count(), 0, 'Rien tant que rien n’attend')

  // La session demande : le toast et la section apparaissent, sans recharger.
  for (let i = 0; i < 100 && !declaredVisible; i++) await delay(100)
  assert.ok(declaredVisible, 'La page se déclare visible au serveur')
  const first = await ask({
    question: 'Monter vite en 7.0 maintenant ?',
    context: '**Vite 7.0** est sorti hier. Les tests passent sur la branche `chore/vite-7`, mais deux plugins affichent des avertissements de dépréciation.\n\n- Diff : 4 fichiers',
    options: ['Oui, fusionner', 'Attendre la 7.0.1', 'Non'],
    default: 'Attendre la 7.0.1',
  })
  const toasts = page.getByRole('region', { name: 'Notifications' })
  await toasts.getByText('Monter vite en 7.0 maintenant ?').waitFor({ timeout: 15000 })
  await section.getByText('Monter vite en 7.0 maintenant ?').waitFor()
  await page.waitForTimeout(300)
  await toasts.screenshot({ path: join(shots, 'decisions-toast.png') })
  await section.screenshot({ path: join(shots, 'decisions-section.png') })

  // Le dialogue : contexte, choix, précision, envoi.
  await toasts.getByRole('button', { name: 'Répondre' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('Vite 7.0', { exact: false }).first().waitFor()
  await dialog.getByRole('radio', { name: /Attendre la 7\.0\.1/ }).waitFor()
  assert.equal(await toasts.count(), 0, 'Ouvrir la décision depuis le toast le traite')
  await dialog.getByRole('radio', { name: /Oui, fusionner/ }).click()
  await dialog.getByLabel(/Précision pour l'agent/).fill('Vérifie d’abord les avertissements des deux plugins.')
  await page.waitForTimeout(200)
  await dialog.screenshot({ path: join(shots, 'decisions-dialog.png') })
  await dialog.getByRole('button', { name: 'Envoyer' }).click()
  await dialog.getByText('Répondu par Alex').waitFor()
  await dialog.screenshot({ path: join(shots, 'decisions-answered.png') })
  await page.keyboard.press('Escape')
  await section.getByText('Monter vite en 7.0 maintenant ?').waitFor({ state: 'detached' })

  const stored = db.prepare('SELECT answer, accepted_at AS acceptedAt, resolved_at AS resolvedAt FROM agent_requests WHERE id = ?').get(first)
  assert.deepEqual(JSON.parse(stored.answer), {
    by: 'user', userId: project.ownerId, option: 'Oui, fusionner', text: 'Vérifie d’abord les avertissements des deux plugins.',
  })
  assert.ok(stored.acceptedAt && stored.resolvedAt)
  const reply = db.prepare("SELECT body FROM session_messages WHERE to_conversation_id = ? AND kind = 'decision'").get(session)
  assert.match(reply.body, /Réponse : « Oui, fusionner »/)
  const notes = db.prepare('SELECT body FROM card_notes WHERE card_id = ? AND conversation_id = ? ORDER BY created_at').all(card.id, session)
  assert.equal(notes.length, 2)

  // Un rangement de cartes en attente, puis deux décisions : l'Activité porte les trois,
  // un clic ouvre la modale dépliée sur la demande, et une décision s'y tranche.
  const mover = db.prepare("SELECT id, title FROM conversations WHERE project_id = ? AND id != ? AND archived_at IS NULL LIMIT 1").get(project.id, session)
  db.prepare(
    `INSERT INTO agent_requests (id, project_id, conversation_id, kind, payload, created_at, settled_at, result, is_error)
     VALUES (?, ?, ?, 'request_card_change', ?, ?, ?, 'Demande déposée.', 0)`,
  ).run(randomUUID(), project.id, mover.id, JSON.stringify({ changes: [{ card: 1, column: 'done', reason: 'Livrée.' }] }), Date.now(), Date.now())
  await ask({ question: 'Fermer l’issue #18 comme doublon de #12 ?', options: ['Oui', 'Non'] })
  const third = await ask({ question: 'Publier la note de version ?', options: ['Oui', 'Plus tard'] }, writer)
  await section.getByText('Fermer l’issue #18', { exact: false }).waitFor({ timeout: 15000 })
  await page.waitForTimeout(300)
  await section.screenshot({ path: join(shots, 'decisions-section-mixed.png') })

  // Un clic sur une demande de la colonne ouvre la modale dépliée sur elle.
  const overview = page.getByRole('dialog', { name: 'Activité globale' })
  await section.getByRole('button', { name: /Fermer l’issue #18/ }).click()
  await overview.getByRole('button', { name: /Non$/ }).waitFor()
  // La troisième se tranche sur place, sans ouvrir le fil.
  await overview.getByRole('button', { name: /Publier la note de version/ }).click()
  await overview.getByRole('button', { name: 'Plus tard' }).click()
  // La ligne dit le verdict donné une seconde, puis part.
  await overview.getByText('Répondu « Plus tard »', { exact: false }).waitFor()
  await overview.getByRole('button', { name: /Publier la note de version/ }).waitFor({ state: 'detached' })
  assert.equal(JSON.parse(db.prepare('SELECT answer FROM agent_requests WHERE id = ?').get(third).answer).option, 'Plus tard')

  // Le rangement : déplié, puis « Ouvrir le fil » ferme la modale.
  await overview.getByRole('button', { name: /1 carte à ranger/ }).click()
  await overview.getByRole('button', { name: 'Ouvrir le fil' }).click()
  await page.waitForURL(`**/c/${mover.id}`)
  await overview.waitFor({ state: 'hidden' })

  // Le fil de la session demandeuse : la question et son issue, à leur place.
  await page.goto(`${base}/p/${project.id}/c/${session}`)
  const asked = page.getByText('Monter vite en 7.0 maintenant ?').first()
  await asked.waitFor()
  await page.getByText('Fermer l’issue #18', { exact: false }).first().waitFor()
  await page.waitForTimeout(300)
  await page.getByRole('main').screenshot({ path: join(shots, 'decisions-thread.png') })

  // La sorte « Décisions » se coupe dans les réglages, comme les autres.
  // Les réglages sont une modale : l'ancienne adresse l'ouvre sur la bonne section.
  await page.goto(`${base}/settings/notifications`)
  const settingsDialog = page.getByRole('dialog', { name: 'Réglages', exact: true })
  await settingsDialog.waitFor()
  await settingsDialog.getByRole('switch', { name: 'Décisions' }).click()
  await expectSetting(context, base, (settings) => settings.notifications.decision === false)

  // Au téléphone : la décision en feuille.
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'fr-FR',
    serviceWorkers: 'block', storageState: await context.storageState(),
  })
  await phone.addInitScript(() => localStorage.setItem('solera.locale', 'fr'))
  const mobile = await phone.newPage()
  mobile.on('pageerror', (error) => errors.push(error.message))
  // Depuis le fil qui la pose : la page `/decisions` n'existe plus.
  await mobile.goto(`${base}/p/${project.id}/c/${session}`)
  await mobile.getByRole('main').getByText('Fermer l’issue #18', { exact: false }).first().waitFor()
  await mobile.getByRole('main').getByRole('button', { name: 'Répondre' }).last().click()
  await mobile.getByRole('dialog').getByRole('radio', { name: 'Oui' }).waitFor()
  await mobile.waitForTimeout(300)
  await mobile.screenshot({ path: join(shots, 'decisions-phone-dialog.png') })
  await phone.close()

  db.close()
  assert.deepEqual(errors, [])
  console.log(`Décisions : parcours complet vérifié. Captures dans ${shots}`)
} finally {
  await browser?.close()
  for (const child of processes) child.kill('SIGTERM')
  await rm(data, { recursive: true, force: true })
}

async function expectSetting(context, base, predicate) {
  for (let i = 0; i < 50; i++) {
    const settings = await (await context.request.get(`${base}/api/me/settings`)).json()
    if (predicate(settings)) return
    await delay(100)
  }
  throw new Error('Le réglage n’a pas été enregistré')
}
