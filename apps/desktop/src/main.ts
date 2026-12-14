import { delimiter, dirname, join } from 'node:path'
import { BrowserWindow, app, dialog, session, shell, type Tray } from 'electron'
import { stablePort } from './port'
import { readPreferences, writePreferences } from './preferences'
import { confirmQuit, type QuitDecision } from './quit'
import { startServer, type RunningServer } from './server'
import { loginShellEnv, pathKey } from './shell-env'
import { text } from './texts'
import { createTray } from './tray'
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
/** L'en-tête `Cookie` de la session de l'app, pour ses propres appels au serveur. */
let cookie = ''
let quitting = false
/** La demande de quitter en cours, le temps que l'utilisateur réponde et que le serveur s'arrête. */
let quitRequest: Promise<void> | null = null
/**
 * La réponse déjà donnée sur les agents au travail : la mise à jour la demande avant
 * d'installer, et `before-quit` ne la redemande pas ensuite.
 */
let quitDecision: QuitDecision | null = null
/** L'app quitte pour de bon : ses fenêtres se ferment au lieu de se cacher. */
let leaving = false
let tray: Tray | null = null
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
const preferencesFile = join(userData, 'preferences.json')
let preferences = readPreferences(preferencesFile)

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
  app.on('second-instance', showWindow)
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
    confirmQuit: decideQuit,
    beginQuit: () => {
      leaving = true
    },
    abandonQuit: () => {
      leaving = false
      quitDecision = null
    },
    stopServer,
    restartServer: async () => {
      if (startServerProcess) await relaunchServer(startServerProcess)
    },
  })
  openWindow()
  status?.close()
  status = null
  tray = createTray({
    show: showWindow,
    quit: () => app.quit(),
    quitOnWindowClose: () => preferences.quitOnWindowClose,
    setQuitOnWindowClose: (value) => {
      preferences = writePreferences(preferencesFile, { quitOnWindowClose: value })
    },
  })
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
  cookie = `${handshake.cookie}=${handshake.session}`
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

/**
 * Arrête le serveur sans quitter l'app, et sans que son arrêt passe pour une panne. Sur
 * *Arrêter*, vide ensuite son groupe de process, et dit ce qui y reste.
 */
async function stopServer(): Promise<void> {
  const running = server
  server = null
  if (!running) return
  await running.stop()
  if (quitDecision !== 'stop' || (await running.purge())) return
  await dialog.showMessageBox({
    type: 'warning',
    message: text('purgeLeftovers'),
    detail: text('purgeLeftoversDetail', { log: logFile }),
    buttons: [text('ok')],
  })
}

/**
 * Ce qu'il faut faire des agents qui travaillent, demandé une fois avant de quitter
 * (`quit.ts`). Vrai si l'app peut quitter.
 */
async function decideQuit(): Promise<boolean> {
  if (quitDecision || !server) return true
  quitDecision = await confirmQuit({ origin, cookie }, logFile).catch((): QuitDecision => 'leave')
  return quitDecision !== null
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
      // Cachée dans la barre système, la fenêtre n'est pas inactive : elle garde sa
      // connexion au serveur, et les notifications des sessions, à leur rythme.
      backgroundThrottling: false,
      preload: join(__dirname, 'preload.cjs'),
    },
  })
  // Le menu reste, ouvert par le bouton de la barre de titre : il ne prend plus une ligne
  // de la fenêtre.
  win.setMenuBarVisibility(false)
  win.once('ready-to-show', () => win.show())
  win.on('close', (event) => {
    if (leaving || preferences.quitOnWindowClose || !tray) return
    event.preventDefault()
    win.hide()
    if (!preferences.trayNoticeShown) void trayNotice()
  })
  void win.loadURL(origin)
}

/** La fenêtre, rouverte depuis l'icône, le Dock ou un second lancement. */
function showWindow(): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) {
    if (origin) openWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/**
 * La première fois que la fenêtre se ferme, dire que Solera reste dans la barre système,
 * et offrir de quitter à la fermeture plutôt.
 */
async function trayNotice(): Promise<void> {
  preferences = writePreferences(preferencesFile, { trayNoticeShown: true })
  const { checkboxChecked } = await dialog.showMessageBox({
    type: 'info',
    message: text(process.platform === 'darwin' ? 'trayNoticeMac' : 'trayNotice'),
    detail: text('trayNoticeDetail'),
    buttons: [text('ok')],
    checkboxLabel: text('trayQuitOnClose'),
    checkboxChecked: false,
  })
  if (!checkboxChecked) return
  preferences = writePreferences(preferencesFile, { quitOnWindowClose: true })
  app.quit()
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

// Fermer la fenêtre la cache, et Solera reste dans la barre système avec ses sessions
// (D14). Avec le réglage « Quitter quand la fenêtre se ferme », la dernière fenêtre
// fermée quitte l'app, sauf sous macOS, où le Dock la rouvre comme le veut ce système.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || preferences.quitOnWindowClose) app.quit()
})
app.on('activate', () => {
  if (origin) showWindow()
})

// Quitter demande d'abord quoi faire des agents qui travaillent encore (`quit.ts`), puis
// arrête le serveur comme le ferait son service : il range les sessions qu'il porte et
// ferme la base. Les hôtes de runner, eux, ne s'arrêtent que sur *Arrêter*.
app.on('before-quit', (event) => {
  if (!server) {
    leaving = true
    return
  }
  event.preventDefault()
  if (quitRequest) return
  quitRequest = decideQuit()
    .then(async (confirmed) => {
      if (!confirmed) return
      quitting = true
      await stopServer()
      app.quit()
    })
    .finally(() => {
      quitRequest = null
    })
})

function fatal(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  dialog.showErrorBox(text('startFailed'), `${message}\n\n${text('seeLog', { log: logFile })}`)
  quitting = true
  void (server?.stop() ?? Promise.resolve()).finally(() => app.exit(1))
}
