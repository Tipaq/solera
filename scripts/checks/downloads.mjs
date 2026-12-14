import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { promisify } from 'node:util'
import { closePanelButton, openProjectPanel, projectPageUrl } from './panel.mjs'

/** Vrais téléchargements du navigateur, uniquement dans la démo temporaire. */
export async function checkDownloads({ page, context, base, project, hero, data }) {
  assert.ok(project.workspacePath.startsWith(`${data}${sep}`))
  const folder = join(project.workspacePath, 'ui-downloads')
  await mkdir(folder)
  const binaryName = "rapport d'été (1) #+%.bin"
  const binary = Buffer.alloc(3 * 1024 * 1024 + 17, 0xa5)
  binary[0] = 0
  const fixtures = new Map([
    ['note.txt', Buffer.from('Version enregistrée sur le serveur.\n')],
    [binaryName, binary],
    ['image.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="blue"/></svg>')],
    ['document.pdf', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 0/Kids[]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n')],
    ['page.html', Buffer.from('<script>window.downloadHtmlExecuted = true</script>')],
    ['vide.txt', Buffer.alloc(0)],
  ])
  for (const [name, content] of fixtures) await writeFile(join(folder, name), content)
  const endpoint = `${base}/api/projects/${project.id}/file/download`
  const downloadUrl = (path) => `${endpoint}?path=${encodeURIComponent(path)}`

  for (const [name, content] of fixtures) {
    const response = await context.request.get(downloadUrl(`ui-downloads/${name}`))
    assert.equal(response.status(), 200)
    assert.deepEqual(await response.body(), content)
    assert.equal(response.headers()['content-type'], 'application/octet-stream')
    assert.equal(response.headers()['x-content-type-options'], 'nosniff')
    assert.equal(response.headers()['cache-control'], 'no-store')
    const disposition = response.headers()['content-disposition']
    assert.ok(disposition.startsWith("attachment; filename*=UTF-8''"))
    assert.equal(decodeURIComponent(disposition.split("UTF-8''")[1]), name)
  }
  const outside = join(data, 'outside-download.txt')
  await writeFile(outside, 'Outside the workspace')
  await symlink(outside, join(folder, 'outside-link'))
  await symlink(data, join(folder, 'outside-dir'))
  await promisify(execFile)('mkfifo', [join(folder, 'pipe')])
  for (const [path, status] of [
    ['missing-file', 404], ['ui-downloads', 404], ['ui-downloads/pipe', 404],
    ['../outside-download.txt', 400], [outside, 400],
    ['ui-downloads/outside-link', 400], ['ui-downloads/outside-dir/outside-download.txt', 400],
  ]) {
    const response = await context.request.get(downloadUrl(path))
    assert.equal(response.status(), status, path)
    assert.equal(response.headers()['content-disposition'], undefined, 'An error is not a downloadable file')
  }
  const anonymous = await context.browser().newContext()
  try {
    assert.equal((await anonymous.request.get(downloadUrl('ui-downloads/note.txt'))).status(), 401)
  } finally { await anonymous.close() }

  const conversationFile = `${base}/api/conversations/${hero.id}/file`
  const worktreeResponse = await context.request.get(`${conversationFile}/download?path=src/lib/forecast.ts`)
  assert.equal(worktreeResponse.status(), 200)
  const savedWorktree = await (await context.request.get(`${conversationFile}?path=src/lib/forecast.ts`)).json()
  assert.equal((await worktreeResponse.body()).toString(), savedWorktree.content)
  const projectResponse = await context.request.get(downloadUrl('src/lib/forecast.ts'))
  assert.notDeepEqual(await projectResponse.body(), await worktreeResponse.body(), 'A conversation downloads its own worktree')
  console.log('OK : téléchargement API, gros binaire, noms Unicode, fichier vide, worktree, authentification et bornage des chemins/liens.')

  await page.setViewportSize({ width: 1440, height: 900 })
  await openProjectPanel(page, base, project)
  const panel = page.locator('[data-panel="workspace"]')
  // Plein écran et ouverture rapide n'ont plus de bouton : la géométrie se règle à la
  // poignée, et l'ouverture rapide à son raccourci. Le panneau n'a plus d'en-tête où
  // les poser.
  const grip = page.getByRole('separator', { name: /^Largeur du panneau/ })
  await grip.focus()
  for (let i = 0; i < 3 && (await panel.getAttribute('data-fullscreen')) === null; i++) await page.keyboard.press('Enter')
  const openFile = async (path) => {
    const picker = page.getByRole('dialog', { name: 'Ouvrir un fichier', exact: true })
    await panel.focus()
    await page.keyboard.press('Control+p')
    await picker.waitFor()
    await picker.getByRole('combobox').fill(path)
    await picker.getByRole('option', { name: path, exact: true }).click()
    await panel.locator('[data-editor-file]').filter({ visible: true }).waitFor()
  }
  const expectDownload = async (name, action) => {
    const pending = page.waitForEvent('download')
    await action()
    const download = await pending
    assert.equal(download.suggestedFilename(), name)
    assert.equal(await download.failure(), null)
    assert.deepEqual(await readFile(await download.path()), fixtures.get(name))
    assert.equal(page.url(), projectPageUrl(base, project), 'Downloading must keep the IDE open')
  }

  // La visionneuse PDF de Chromium prend le focus une centaine de ms après le `load` de
  // son iframe (carte #251). On retient la réponse du PDF jusqu'au milieu de la saisie
  // dans « Ouvrir un fichier » : la fin du chargement tombe alors pendant la frappe, et
  // toute la saisie doit rester dans le champ.
  const holdPdf = async (path) => {
    let release
    const released = new Promise((resolve) => { release = resolve })
    const url = (target) => target.pathname.endsWith('/file/raw') && target.searchParams.get('path') === path
    await page.route(url, async (route) => { await released; await route.continue() })
    const loaded = panel.locator('iframe[data-editor-file]').evaluate((frame) => new Promise((resolve) => frame.addEventListener('load', resolve, { once: true })))
    return { release, loaded, unroute: () => page.unroute(url) }
  }
  const typeWhilePdfLoads = async ({ release, loaded, unroute }) => {
    await page.evaluate(() => {
      window.pdfFocusSteals = 0
      window.countPdfFocusSteals = () => { if (document.activeElement?.tagName === 'IFRAME') window.pdfFocusSteals++ }
      addEventListener('blur', window.countPdfFocusSteals)
    })
    const picker = page.getByRole('dialog', { name: 'Ouvrir un fichier', exact: true })
    const field = picker.getByRole('combobox')
    const typed = 'ui-downloads/vide.txt'
    await page.keyboard.press('Control+p')
    await picker.waitFor()
    await field.pressSequentially(typed.slice(0, 4))
    release()
    await loaded
    await field.pressSequentially(typed.slice(4), { delay: 60 })
    await unroute()
    const steals = await page.evaluate(() => {
      removeEventListener('blur', window.countPdfFocusSteals)
      return window.pdfFocusSteals
    })
    assert.ok(steals > 0, 'The PDF viewer took the focus while loading')
    assert.equal(await field.inputValue(), typed, 'Typing must stay in the field while a PDF finishes loading')
    assert.equal(await field.evaluate((element) => element === document.activeElement), true)
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
  }

  await openFile('ui-downloads/note.txt')
  const code = panel.locator('.cm-content')
  await code.fill('Brouillon local, à conserver.')
  await expectDownload('note.txt', () => panel.getByRole('button', { name: 'Télécharger la version enregistrée de ui-downloads/note.txt', exact: true }).click())
  assert.equal(await code.innerText(), 'Brouillon local, à conserver.')
  assert.equal(await panel.getByRole('button', { name: 'Enregistrer', exact: true }).isEnabled(), true)

  await panel.getByRole('button', { name: `Actions de ${binaryName}`, exact: true }).click()
  await expectDownload(binaryName, () => page.getByRole('menuitem', { name: 'Télécharger', exact: true }).click())
  await panel.getByRole('treeitem', { name: /^page\.html(?:\s|$)/ }).click({ button: 'right' })
  await expectDownload('page.html', () => page.getByRole('menuitem', { name: 'Télécharger', exact: true }).click())
  assert.equal(await page.evaluate(() => window.downloadHtmlExecuted), undefined)

  for (const name of ['image.svg', 'document.pdf', binaryName, 'vide.txt']) {
    const path = `ui-downloads/${name}`
    const pdf = name === 'document.pdf' ? await holdPdf(path) : null
    await openFile(path)
    await expectDownload(name, () => panel.getByRole('button', { name: `Télécharger ${path}`, exact: true }).click())
    if (pdf) await typeWhilePdfLoads(pdf)
  }
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await openFile('ui-downloads/note.txt')
    const button = panel.getByRole('button', { name: 'Télécharger la version enregistrée de ui-downloads/note.txt', exact: true })
    const bounds = await button.boundingBox()
    assert.ok(bounds.width >= 44 && bounds.height >= 44)
    await expectDownload('note.txt', () => button.click())
    assert.equal(await code.innerText(), 'Brouillon local, à conserver.')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await panel.getByRole('button', { name: 'Quitter le plein écran', exact: true }).click()
  await (await closePanelButton(page)).click()
  await panel.waitFor({ state: 'hidden' })
  console.log('OK : téléchargements via les deux menus et l’éditeur, images/PDF/binaire, brouillon préservé et mobile.')
}
