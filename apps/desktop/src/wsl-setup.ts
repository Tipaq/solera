import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { BrowserWindow, Menu, MenuItem, app, dialog, net, shell } from 'electron'
import { startWslServer, type RunningServer } from './server'
import { text } from './texts'
import {
  WslUnavailable,
  chooseDistribution,
  installServer,
  listDistributions,
  migrateWindowsData,
  readWslSettings,
  runWsl,
  workstations,
  writeWslSettings,
  type Distribution,
  type WslProblem,
} from './wsl'

/** La page d'installation de WSL, que l'écran d'absence propose d'ouvrir. */
const WSL_GUIDE = 'https://learn.microsoft.com/windows/wsl/install'

export interface WslSetupOptions {
  userData: string
  logFile: string
  /** `apps/desktop/wsl`, où sont les scripts lancés dans la distribution. */
  scripts: string
  port: number
  lang: string
  status: Status
}

/** Ce que l'app montre pendant la préparation, qui télécharge le serveur à chaque version. */
export interface Status {
  show(message: string): void
  close(): void
}

/**
 * Prépare le serveur de l'app Windows dans WSL2 et rend de quoi le lancer, ou null quand
 * WSL2 manque : l'app l'a alors expliqué, et quitte.
 *
 * La distribution est celle par défaut de WSL, ou celle choisie dans le menu de l'app. À
 * chaque version de l'app, le serveur de la même release y est téléchargé
 * (`wsl/install.sh`) ; les données d'une app d'avant WSL2 y sont recopiées une fois
 * (`wsl/migrate.sh`), l'original laissé sous Windows.
 */
export async function prepareWslServer(options: WslSetupOptions): Promise<(() => RunningServer) | null> {
  const settingsFile = join(options.userData, 'wsl.json')
  const settings = readWslSettings(settingsFile)
  let distributions: Distribution[]
  let distribution: Distribution
  try {
    distributions = await listDistributions(runWsl)
    distribution = chooseDistribution(distributions, settings.distribution ?? null)
  } catch (err) {
    if (!(err instanceof WslUnavailable)) throw err
    // La fenêtre d'état reste ouverte jusqu'au départ de l'app : fermer la dernière
    // fenêtre quitte l'app, avant que la boîte de dialogue ne s'affiche.
    await explain(err.problem)
    return null
  }
  const name = distribution.name

  const version = app.getVersion()
  const provided = process.env.SOLERA_DESKTOP_WSL_ARCHIVES
  // Une construction de développement n'a pas de release dont télécharger le serveur.
  if (!provided && (!app.isPackaged || !/^\d+\.\d+\.\d+$/.test(version))) {
    throw new Error(text('wslDevBuild', { version }))
  }
  const archives = provided ?? join(app.getPath('temp'), `solera-wsl-${version}`)
  options.status.show(text('wslInstalling', { version, distribution: name }))
  const launcher = await installServer({
    run: runWsl,
    distribution: name,
    version,
    script: script(options.scripts, 'install.sh'),
    archives,
    archivesProvided: provided !== undefined,
    download: async (url, file) => {
      options.status.show(text('wslDownloading', { file: url.slice(url.lastIndexOf('/') + 1) }))
      mkdirSync(archives, { recursive: true })
      await download(url, file)
    },
    join,
  })
  if (!provided) rmSync(archives, { recursive: true, force: true })

  // Le serveur d'avant WSL2 rangeait ses données sous Windows, dans ce même dossier.
  if (!settings.migratedTo && existsSync(join(options.userData, 'data', 'solera.db'))) {
    options.status.show(text('wslMigrating', { distribution: name }))
    await migrateWindowsData({
      run: runWsl,
      distribution: name,
      script: script(options.scripts, 'migrate.sh'),
      userData: options.userData,
      version,
    })
    writeWslSettings(settingsFile, { migratedTo: name })
  }

  addDistributionMenu(distributions, name, settingsFile)
  return () =>
    startWslServer({ distribution: name, launcher, version, port: options.port, lang: options.lang, logFile: options.logFile })
}

/**
 * Un script de `wsl/`. Une extraction sous Windows peut lui avoir donné des fins de ligne
 * CRLF, que sh lirait comme une partie des commandes.
 */
function script(dir: string, name: string): string {
  return readFileSync(join(dir, name), 'utf8').replace(/\r\n/g, '\n')
}

/**
 * Télécharge côté Windows ce que la distribution n'a pas pu : par la pile réseau
 * d'Electron, qui suit le proxy du système.
 */
async function download(url: string, file: string): Promise<void> {
  const response = await net.fetch(url)
  if (!response.ok || !response.body) throw new Error(`${url}: HTTP ${response.status}`)
  const partial = `${file}.part`
  await pipeline(Readable.fromWeb(response.body as WebReadableStream), createWriteStream(partial))
  renameSync(partial, file)
}

/** WSL2 manque : dire comment l'installer, puis quitter. */
async function explain(problem: WslProblem): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'info',
    message: text(problem.kind === 'wsl1' ? 'wsl1' : 'wslMissing'),
    detail: problem.kind === 'wsl1' ? text('wsl1Detail', { distribution: problem.distribution }) : text('wslMissingDetail'),
    buttons: [text('wslGuide'), text('quit')],
    defaultId: 0,
    cancelId: 1,
  })
  if (response === 0) await shell.openExternal(WSL_GUIDE)
}

/**
 * Le choix de la distribution, dans le menu de l'app (le bouton de la barre de titre).
 * Les données vivent dans la distribution : en changer relance l'app sur un autre Solera.
 */
function addDistributionMenu(distributions: Distribution[], current: string, settingsFile: string): void {
  const menu = Menu.getApplicationMenu()
  const choices = workstations(distributions).filter((distribution) => distribution.version === 2)
  if (!menu || choices.length < 2) return
  const items = new Map<string, MenuItem>()
  for (const distribution of choices) {
    items.set(
      distribution.name,
      new MenuItem({
        label: distribution.isDefault ? text('wslDefault', { distribution: distribution.name }) : distribution.name,
        type: 'radio',
        checked: distribution.name === current,
        click: () => void switchTo(distribution.name),
      }),
    )
  }
  const switchTo = async (name: string) => {
    if (name === current) return
    const { response } = await dialog.showMessageBox({
      type: 'question',
      message: text('wslSwitch', { distribution: name }),
      detail: text('wslSwitchDetail'),
      buttons: [text('restart'), text('cancel')],
      defaultId: 0,
      cancelId: 1,
    })
    if (response !== 0) {
      // Le bouton radio s'est déjà coché : il revient sur la distribution en cours.
      const previous = items.get(current)
      if (previous) previous.checked = true
      return
    }
    writeWslSettings(settingsFile, { distribution: name })
    app.relaunch()
    app.quit()
  }
  const submenu = new Menu()
  for (const item of items.values()) submenu.append(item)
  menu.append(new MenuItem({ label: text('wslMenu'), submenu }))
  Menu.setApplicationMenu(menu)
}

/**
 * Une petite fenêtre qui dit ce que fait l'app avant que la sienne ne s'ouvre. À fermer
 * après l'ouverture de la fenêtre de l'app : la dernière fenêtre fermée quitte l'app.
 */
export function statusWindow(background: string): Status {
  let win: BrowserWindow | null = null
  let latest = ''
  const render = () => {
    if (!win || win.isDestroyed() || win.webContents.isLoading()) return
    void win.webContents.executeJavaScript(`document.getElementById('m').textContent = ${JSON.stringify(latest)}`)
  }
  return {
    show(message) {
      latest = message
      if (win) {
        render()
        return
      }
      win = new BrowserWindow({
        width: 480,
        height: 140,
        resizable: false,
        minimizable: false,
        maximizable: false,
        title: 'Solera',
        backgroundColor: background,
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
      })
      win.setMenuBarVisibility(false)
      win.webContents.on('did-finish-load', render)
      const html =
        '<!doctype html><meta charset="utf-8"><body style="margin:0;height:100vh;display:flex;align-items:center;' +
        `justify-content:center;background:${background};color:#e1e3ef;font:14px system-ui,sans-serif;` +
        'text-align:center;padding:0 24px;box-sizing:border-box"><p id="m"></p>'
      void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    },
    close() {
      win?.destroy()
      win = null
    },
  }
}
