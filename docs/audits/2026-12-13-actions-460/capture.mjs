// Captures des Actions (#460) : la Bibliothèque et l'onglet d'un projet, avec les données de démo.
// node capture.mjs <racine du dépôt> <dossier des captures> <proto|branch>
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [root, out, flavour] = process.argv.slice(2)
const { launchBrowser } = await import(join(root, 'scripts/checks/browser.mjs'))
const { writeFakeClaude } = await import(join(root, 'scripts/checks/fake-clis.mjs'))
const serverDir = join(root, 'apps/server')
const webDir = join(root, 'apps/web')
const data = await mkdtemp(join(tmpdir(), 'solera-460-cap-'))
await mkdir(out, { recursive: true })
const processes = []
const freePort = async () => { const s = createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const p = s.address().port; await new Promise((r) => s.close(r)); return p }
const run = (args, cwd, env) => { const c = spawn(process.execPath, args, { cwd, env, stdio: 'pipe' }); processes.push(c); c.diag = ''; for (const st of [c.stdout, c.stderr]) st.on('data', (d) => { c.diag = (c.diag + d).slice(-4000) }); return c }
const ready = async (url, child) => { for (let i = 0; i < 300; i++) { if (child.exitCode !== null) throw new Error(child.diag); if (await fetch(url).then((r) => r.ok).catch(() => false)) return; await delay(100) } throw new Error(child.diag) }

let browser
try {
  const apiPort = await freePort(), webPort = await freePort()
  const config = join(data, 'config.toml')
  const fake = await writeFakeClaude(data)
  await writeFile(config, `[agents.claude]\nbinary = "${fake}"\n[agents.codex]\nenabled = false\n[agents.opencode]\nenabled = false\n`)
  const env = { ...process.env, SOLERA_PORT: String(apiPort), SOLERA_HOST: '127.0.0.1', SOLERA_CONFIG: config, SOLERA_DATA_DIR: join(data, 'data'), SOLERA_WEB_ROOT: join(data, 'web'), SOLERA_ENVS: 'off' }
  const server = run(['--import', 'tsx', 'src/main.ts'], serverDir, env)
  const vite = run([join(webDir, 'node_modules/vite/bin/vite.js'), '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], webDir, env)
  const base = `http://127.0.0.1:${webPort}`
  await Promise.all([ready(`http://127.0.0.1:${apiPort}/api/health`, server), ready(base, vite)])
  const seed = run(['--import', 'tsx', 'src/cli/demo-seed.ts'], serverDir, env)
  const [code] = await once(seed, 'exit'); if (code !== 0) throw new Error(seed.diag)
  browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'fr-FR', serviceWorkers: 'block' })
  await context.addInitScript((o) => { if (window === window.top && location.origin === o) localStorage.setItem('solera.locale', 'fr') }, new URL(base).origin)
  await context.request.post(`${base}/api/auth/login`, { data: { username: 'alex', password: 'solera-demo' } })
  const api = async (p) => (await context.request.get(`${base}${p}`)).json()
  const projects = await api('/api/projects')
  const atlas = projects.find((p) => p.name === 'Atlas API'), nimbus = projects.find((p) => p.name === 'Nimbus')
  const conv = (await api(`/api/projects/${nimbus.id}/conversations`)).find((c) => c.agent === 'claude')
  const add = (p, d) => context.request.post(`${base}/api/projects/${p.id}/actions`, { data: d })
  await add(atlas, { label: 'Lint', kind: 'task', command: 'pnpm lint' })
  await add(atlas, { label: 'Sauvegarde', kind: 'task', command: 'echo save', schedule: { cadence: { kind: 'cron', expression: '0 3 * * *' }, maxDurationMinutes: 30 } })
  await add(nimbus, { label: 'Tests', kind: 'task', command: 'pnpm test' })
  await add(nimbus, { label: 'Dev', kind: 'service', command: 'pnpm dev' })
  const loose = await context.request.post(`${base}/api/schedules`, { data: { scope: 'none', name: 'Veille hebdo', agent: 'claude', config: conv.config, prompt: 'Résume la semaine.', cadence: { kind: 'cron', expression: '0 9 * * 1' }, onDemand: true } })
  if (!loose.ok()) console.warn('tâche hors projet :', await loose.text())
  const page = await context.newPage()
  const settle = async () => { await page.waitForLoadState('networkidle').catch(() => {}); await delay(800) }
  const shot = async (name, locator) => (locator ?? page).screenshot({ path: join(out, `${flavour}-${name}.png`), animations: 'disabled' })

  // La Bibliothèque, onglet Actions.
  await page.goto(`${base}/bibliotheque/actions`); await settle()
  await shot('library-launcher')
  const band = page.locator('[data-toolbar]').first()
  await shot('library-toolbar', band)
  if (flavour === 'branch') {
    for (const id of [atlas.id, nimbus.id]) await shot(`library-group-${id === atlas.id ? 'atlas' : 'nimbus'}`, page.locator(`[data-actions-project="${id}"]`))
  }
  await page.getByRole('button', { name: /^Filtrer/ }).first().click(); await delay(400)
  await shot('library-filter', page.getByRole('dialog', { name: 'Filtrer' }))
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^Affichage/ }).first().click(); await delay(300)
  await page.getByRole('radio', { name: 'Liste' }).first().click(); await page.keyboard.press('Escape'); await settle()
  await shot('library-list')
  // L'onglet Actions d'un projet.
  await page.goto(flavour === 'proto' ? `${base}/cartes/${atlas.id}/actions` : `${base}/cartes/${atlas.id}?onglet=actions`); await settle()
  await page.getByRole('button', { name: /^Affichage/ }).first().click(); await delay(300)
  await page.getByRole('radio', { name: 'Lanceur' }).first().click(); await page.keyboard.press('Escape'); await settle()
  await shot('project-launcher')
  console.log('ok', out)
} finally {
  await browser?.close()
  for (const c of processes) c.kill('SIGTERM')
}
process.exit(0)
