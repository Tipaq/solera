import { delimiter, dirname, join } from 'node:path'
import { BrowserWindow, app, dialog, session, shell } from 'electron'
import { stablePort } from './port'
import { startServer, type RunningServer } from './server'
import { loginShellEnv, pathKey } from './shell-env'
import { text } from './texts'
import { setupUpdates } from './updates'
import { setupWindowChrome, windowChromeOptions } from './window-chrome'
import { prepareWslServer, statusWindow, type Status } from './wsl-setup'

/**
 * Processus principal de l'application de bureau.
 *
 * Il lance le serveur de Solera, celui des releases : avec le Node embarqué sous macOS et
 * Linux, dans WSL2 sous Windows (`wsl-setup.ts`). Il pose en cookie la session que ce
 * serveur lui remet, sous le nom qu'il lui donne, et montre dans une fenêtre l'interface
 * qu'il sert. Tout le reste est l'application web, la même que sur une instance
 * hébergée, qui adapte ses écrans au profil `desktop` que le serveur lui annonce.
 */

/**
 * Le fond de l'application, pour qu'aucun éclair blanc ne précède le premier rendu.
 * L'interface le remplace ensuite par celui de son thème (`window-chrome.ts`).
 */
const BACKGROUND = '#0b0d1c'

let server: RunningServer | null = null
let origin = ''
let quitting = false
/** De quoi relancer le serveur : après une panne, ou une mise à jour qui n'a pas pu partir. */
let startServerProcess: (() => RunningServer) | null = null
/** Sous Windows, ce que fait l'app pendant qu'elle prépare le serveur dans WSL. */
let status: Status | null = null

// Un profil jetable pour le contrôle de lancement (scripts/desktop-ui-check.mjs), qui ne
// touche ni aux projets ni aux réglages de l'utilisateur. Avant toute lecture du chemin.
// Sous Windows, dans AppData\Local plutôt que Roaming : la base d'avant WSL2 y est restée,
// et un profil itinérant recopierait le journal à chaque ouverture de session.
if (process.env.SOLERA_DESKTOP_USER_DATA) app.setPath('userData', process.env.SOLERA_DESKTOP_USER_DATA)
else if (process.platform === 'win32' && process.env.LOCALAPPDATA) app.setPath('userData', join(process.env.LOCALAPPDATA, 'Solera'))
const userData = app.getPath('userData')
const logFile = join(userData, 'logs', 'server.log')

// Empaquetée, l'app trouve le serveur et Node dans ses ressources ; lancée depuis le
// dépôt, dans `stage/`, que remplit `scripts/desktop-stage.mjs`. Sous Windows, ses
// ressources ne portent que les scripts lancés dans WSL (`wsl/`).
const resources = app.isPackaged ? process.resourcesPath : join(__dirname, '..', 'stage')
const wslScripts = app.isPackaged ? join(process.resourcesPath, 'wsl') : join(__dirname, '..', 'wsl')
const node = join(resources, 'node', 'bin', 'node')

// Une seule instance : deux serveurs sur la même base se disputeraient le planificateur et
// la synchro du board, et le second ouvrirait sa page sur un autre port, donc sans les
// brouillons ni les préférences du premier.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) {
      if (origin) openWindow()
      return
    }
    if (win.isMinimized()) win.restore()
    win.focus()
  })
  app.whenReady().then(boot).catch(fatal)
}

async function boot(): Promise<void> {
  setupWindowChrome(isAppUrl)
  const lang = posixLocale(app.getSystemLocale())
  const port = await stablePort(join(userData, 'desktop.json'))
  const start = process.platform === 'win32' ? await prepareWsl(port, lang) : await prepareNative(port, lang)
  if (!start) {
    quitting = true
    app.quit()
    return
  }
  startServerProcess = start

  await launch(start)
  setupUpdates({
    userData,
    logDir: dirname(logFile),
    isAppUrl,
    stopServer,
    restartServer: async () => {
      if (startServerProcess) await relaunchServer(startServerProcess)
    },
  })
  openWindow()
  status?.close()
  status = null
}

async function prepareNative(port: number, lang: string): Promise<() => RunningServer> {
  const env = await loginShellEnv(node, lang)
  // Node et npm embarqués en dernier recours : ceux que l'utilisateur maintient passent
  // devant, mais Solera peut installer un CLI et le lancer sur un poste qui n'a rien.
  const key = pathKey(env)
  env[key] = [env[key], dirname(node)].filter(Boolean).join(delimiter)
  return () =>
    startServer({
      node,
      runtime: join(resources, 'solera'),
      dataDir: join(userData, 'data'),
      configFile: join(userData, 'config.toml'),
      logFile,
      port,
      env,
    })
}

/** Le serveur dans WSL2 ; null quand WSL2 manque, ce que l'app a expliqué avant de quitter. */
async function prepareWsl(port: number, lang: string): Promise<(() => RunningServer) | null> {
  status = statusWindow(BACKGROUND)
  status.show(text('wslStarting'))
  return prepareWslServer({ userData, logFile, scripts: wslScripts, port, lang, status })
}

/**
 * La locale du système en nom POSIX : `fr-FR` devient `fr_FR.UTF-8`, `zh-Hans-CN`
 * `zh_CN.UTF-8` (l'écriture n'a pas de place dans ce nom). Sans région, l'anglais.
 */
function posixLocale(tag: string): string {
  const [language, ...subtags] = tag.split(/[-_]/)
  const region = subtags.find((subtag) => /^[A-Z]{2}$/.test(subtag))
  return language && region ? `${language}_${region}.UTF-8` : 'en_US.UTF-8'
}

async function launch(start: () => RunningServer): Promise<void> {
  const started = start()
  server = started
  const handshake = await started.ready
  origin = handshake.origin
  // Sans date d'expiration : le cookie ne survit pas à l'app, et le serveur ouvre une
  // session neuve à chaque lancement.
  await session.defaultSession.cookies.set({
    url: origin,
    name: handshake.cookie,
    value: handshake.session,
    httpOnly: true,
    sameSite: 'lax',
  })
  started.onExit((code) => {
    if (quitting || server !== started) return
    server = null
    void stopped(code, start)
  })
}

/** Le serveur est tombé en cours de route : le dire, et proposer de le relancer. */
async function stopped(code: number | null, start: () => RunningServer): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'error',
    message: text('stopped'),
    detail: text('stoppedDetail', { code: String(code), log: logFile }),
    buttons: [text('restart'), text('quit')],
    defaultId: 0,
    cancelId: 1,
  })
  if (response !== 0) {
    app.quit()
    return
  }
  await relaunchServer(start)
}

async function relaunchServer(start: () => RunningServer): Promise<void> {
  try {
    await launch(start)
    for (const win of BrowserWindow.getAllWindows()) win.reload()
  } catch (err) {
    fatal(err)
  }
}

/** Arrête le serveur sans quitter l'app, et sans que son arrêt passe pour une panne. */
async function stopServer(): Promise<void> {
  const running = server
  server = null
  await running?.stop()
}

function openWindow(): void {
  const win = new BrowserWindow({
    ...windowChromeOptions(BACKGROUND),
    width: 1440,
    height: 920,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: 'Solera',
    backgroundColor: BACKGROUND,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
      preload: join(__dirname, 'preload.cjs'),
    },
  })
  // Le menu reste, ouvert par le bouton de la barre de titre : il ne prend plus une ligne
  // de la fenêtre.
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => win.show())
  void win.loadURL(origin)
}

// Les liens : l'interface reste dans ses fenêtres, tout le reste part dans le navigateur
// du système. Posé sur chaque contenu créé, fenêtres filles comprises.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    if (isAppUrl(url)) return { action: 'allow' }
    openExternal(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return
    event.preventDefault()
    openExternal(url)
  })
})

function isAppUrl(url: string): boolean {
  try {
    return origin !== '' && new URL(url).origin === origin
  } catch {
    return false
  }
}

/** Une page ou un courriel, rien d'autre : un lien écrit par un agent n'ouvre ni fichier ni application. */
function openExternal(url: string): void {
  let protocol: string
  try {
    protocol = new URL(url).protocol
  } catch {
    return
  }
  if (protocol === 'http:' || protocol === 'https:' || protocol === 'mailto:') void shell.openExternal(url)
}

// Sur macOS, fermer la fenêtre laisse l'app et ses sessions tourner, comme le veut ce
// système, et le Dock la rouvre. Ailleurs, la dernière fenêtre fermée quitte l'app.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0 && origin) openWindow()
})

// Quitter arrête le serveur comme le ferait son service : il range les sessions en cours
// et ferme la base, au lieu de laisser des CLI orphelins.
app.on('before-quit', (event) => {
  if (!server) return
  event.preventDefault()
  quitting = true
  const running = server
  server = null
  void running.stop().finally(() => app.quit())
})

function fatal(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  dialog.showErrorBox(text('startFailed'), `${message}\n\n${text('seeLog', { log: logFile })}`)
  quitting = true
  void (server?.stop() ?? Promise.resolve()).finally(() => app.exit(1))
}
