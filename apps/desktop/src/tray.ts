import { join } from 'node:path'
import { Menu, MenuItem, Tray, app, nativeImage, type NativeImage } from 'electron'
import { text } from './texts'

export interface TrayOptions {
  /** Montre la fenêtre, la recrée au besoin. */
  show(): void
  quit(): void
  quitOnWindowClose(): boolean
  setQuitOnWindowClose(value: boolean): void
}

/**
 * L'icône de Solera dans la barre système (la barre de menus sous macOS), où l'app reste
 * quand sa fenêtre se ferme : les agents continuent, et c'est de là qu'on la rouvre ou
 * qu'on la quitte. Le réglage « Quitter quand la fenêtre se ferme » y est, et hors de
 * macOS dans le menu de l'app aussi, pour les bureaux Linux qui n'affichent pas les
 * icônes de la barre.
 */
export function createTray(options: TrayOptions): Tray {
  const tray = new Tray(trayIcon())
  tray.setToolTip('Solera')
  const appMenuItem = addToAppMenu(options, () => refresh())
  const refresh = () => {
    if (appMenuItem) appMenuItem.checked = options.quitOnWindowClose()
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: text('trayOpen'), click: options.show },
        { type: 'separator' },
        {
          label: text('trayQuitOnClose'),
          type: 'checkbox',
          checked: options.quitOnWindowClose(),
          click: (item) => {
            options.setQuitOnWindowClose(item.checked)
            refresh()
          },
        },
        { type: 'separator' },
        { label: text('quit'), click: options.quit },
      ]),
    )
  }
  refresh()
  // Sous Windows et Linux, un clic rouvre la fenêtre ; sous macOS, il ouvre le menu.
  if (process.platform !== 'darwin') tray.on('click', options.show)
  return tray
}

/** Le réglage dans le menu de l'app aussi, que le bouton de la barre de titre ouvre. */
function addToAppMenu(options: TrayOptions, changed: () => void): MenuItem | null {
  // La barre de menus de macOS n'accueille que des menus : l'icône y suffit.
  const menu = process.platform === 'darwin' ? null : Menu.getApplicationMenu()
  if (!menu) return null
  const item = new MenuItem({
    label: text('trayQuitOnClose'),
    type: 'checkbox',
    checked: options.quitOnWindowClose(),
    click: (clicked) => {
      options.setQuitOnWindowClose(clicked.checked)
      changed()
    },
  })
  menu.append(item)
  Menu.setApplicationMenu(menu)
  return item
}

/**
 * L'icône de l'app, réduite pour la barre, en deux tailles pour les écrans à haute
 * densité. Empaquetée par `files` (electron-builder.yml) : les ressources de construction
 * n'entrent pas d'elles-mêmes dans l'app.
 */
function trayIcon(): NativeImage {
  const source = nativeImage.createFromPath(join(app.getAppPath(), 'resources', 'icon.png'))
  const image = nativeImage.createEmpty()
  for (const scaleFactor of [1, 2]) {
    const size = 16 * scaleFactor
    image.addRepresentation({ scaleFactor, width: size, height: size, buffer: source.resize({ width: size, height: size, quality: 'best' }).toPNG() })
  }
  return image
}
