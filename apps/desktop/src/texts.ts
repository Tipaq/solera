import { app } from 'electron'

/**
 * Les quelques phrases du processus principal. Elles restent hors du catalogue de
 * l'application web (`apps/web/src/lib/i18n`) : elles s'affichent justement quand le
 * serveur, qui sert l'interface et ce catalogue, ne répond pas.
 */
const MESSAGES = {
  en: {
    startFailed: 'Solera could not start',
    stopped: 'The Solera server stopped unexpectedly.',
    stoppedDetail: 'Exit code {code}. The log is in {log}.',
    seeLog: 'The log is in {log}.',
    restart: 'Restart',
    quit: 'Quit',
    cancel: 'Cancel',
    trayOpen: 'Open Solera',
    trayQuitOnClose: 'Quit when the window closes',
    trayNotice: 'Solera keeps running in the system tray',
    trayNoticeMac: 'Solera keeps running in the menu bar',
    trayNoticeDetail:
      'Your agents keep working with the window closed. Open Solera again from its icon, and quit it from the icon menu.',
    ok: 'OK',
    quitWorkingOne: 'An agent is still working',
    quitWorkingMany: '{count} agents are still working',
    quitDetailStop: 'Stop: every agent stops now, and Solera checks that nothing is left running.',
    quitDetailLetFinish:
      'Let finish: the agents keep working after Solera closes. What they do waits on this computer and shows up the next time you open Solera.',
    quitDetailInServer: 'These sessions run inside the Solera server: they stop with it, whatever you choose.',
    quitDetailSomeInServer: '{count} of them run inside the Solera server and stop with it either way.',
    stopAgents: 'Stop',
    letFinish: 'Let finish',
    stopFailed: 'Solera could not stop the agents',
    stopFailedDetail: '{message}\n\nThe log is in {log}.',
    quitAnyway: 'Quit anyway',
    stopLeftovers: 'Some agent processes are still running',
    stopLeftoversDetail: 'Runner hosts still alive, by process id: {pids}. The log is in {log}.',
    purgeLeftovers: 'Some processes started by the agents are still running',
    purgeLeftoversDetail: 'Solera stopped, but its process group is not empty. The log is in {log}.',
    wslStarting: 'Starting Solera in WSL…',
    wslInstalling: 'Preparing Solera {version} in WSL ({distribution})…',
    wslDownloading: 'Downloading {file} from Windows…',
    wslMigrating: 'Copying your Solera data from Windows to WSL ({distribution})…',
    wslMissing: 'Solera needs WSL 2',
    wslMissingDetail:
      'On Windows, the Solera server runs inside WSL 2, the Linux built into Windows. Install it from PowerShell, as administrator:\n\n    wsl --install\n\nRestart Windows, open Ubuntu once to create your Linux user, then open Solera again.',
    wsl1: 'Solera needs WSL 2',
    wsl1Detail:
      '{distribution} runs under WSL 1. Convert it from PowerShell, then open Solera again:\n\n    wsl --set-version {distribution} 2',
    wslGuide: 'Open the WSL guide',
    wslDevBuild:
      'Version {version} has no release to download the server from: set SOLERA_DESKTOP_WSL_ARCHIVES to a folder holding solera-v{version}-linux-x64.tar.gz and its SHA256SUMS.',
    wslMenu: 'WSL distribution',
    wslDefault: '{distribution} (default)',
    wslSwitch: 'Run Solera in {distribution}?',
    wslSwitchDetail:
      'Solera restarts in that distribution, with the projects and conversations kept there. Those of the current one stay where they are.',
  },
  fr: {
    startFailed: "Solera n'a pas pu démarrer",
    stopped: "Le serveur de Solera s'est arrêté de façon inattendue.",
    stoppedDetail: 'Code de sortie {code}. Le journal est dans {log}.',
    seeLog: 'Le journal est dans {log}.',
    restart: 'Relancer',
    quit: 'Quitter',
    cancel: 'Annuler',
    trayOpen: 'Ouvrir Solera',
    trayQuitOnClose: 'Quitter quand la fenêtre se ferme',
    trayNotice: 'Solera reste ouvert dans la barre système',
    trayNoticeMac: 'Solera reste ouvert dans la barre de menus',
    trayNoticeDetail:
      "Vos agents continuent de travailler fenêtre fermée. Rouvrez Solera depuis son icône, et quittez-le depuis le menu de l'icône.",
    ok: 'OK',
    quitWorkingOne: 'Un agent travaille encore',
    quitWorkingMany: '{count} agents travaillent encore',
    quitDetailStop: "Arrêter : chaque agent s'arrête maintenant, et Solera vérifie qu'il ne reste rien.",
    quitDetailLetFinish:
      "Laisser finir : les agents continuent après la fermeture de Solera. Ce qu'ils font attend sur ce poste et apparaît à la prochaine ouverture de Solera.",
    quitDetailInServer: "Ces sessions tournent dans le serveur de Solera : elles s'arrêtent avec lui, quoi que vous choisissiez.",
    quitDetailSomeInServer: "{count} d'entre elles tournent dans le serveur de Solera et s'arrêtent avec lui de toute façon.",
    stopAgents: 'Arrêter',
    letFinish: 'Laisser finir',
    stopFailed: "Solera n'a pas pu arrêter les agents",
    stopFailedDetail: '{message}\n\nLe journal est dans {log}.',
    quitAnyway: 'Quitter quand même',
    stopLeftovers: "Des processus d'agents tournent encore",
    stopLeftoversDetail: 'Hôtes de runner encore en vie, par numéro de process : {pids}. Le journal est dans {log}.',
    purgeLeftovers: 'Des processus lancés par les agents tournent encore',
    purgeLeftoversDetail: "Solera s'est arrêté, mais son groupe de processus n'est pas vide. Le journal est dans {log}.",
    wslStarting: 'Démarrage de Solera dans WSL…',
    wslInstalling: 'Préparation de Solera {version} dans WSL ({distribution})…',
    wslDownloading: 'Téléchargement de {file} depuis Windows…',
    wslMigrating: 'Copie de vos données Solera de Windows vers WSL ({distribution})…',
    wslMissing: 'Solera a besoin de WSL 2',
    wslMissingDetail:
      'Sous Windows, le serveur de Solera tourne dans WSL 2, le Linux intégré à Windows. Installez-le depuis PowerShell, en administrateur :\n\n    wsl --install\n\nRedémarrez Windows, ouvrez Ubuntu une fois pour créer votre utilisateur Linux, puis rouvrez Solera.',
    wsl1: 'Solera a besoin de WSL 2',
    wsl1Detail:
      '{distribution} tourne sous WSL 1. Convertissez-la depuis PowerShell, puis rouvrez Solera :\n\n    wsl --set-version {distribution} 2',
    wslGuide: 'Ouvrir le guide de WSL',
    wslDevBuild:
      "La version {version} n'a pas de release d'où télécharger le serveur : posez SOLERA_DESKTOP_WSL_ARCHIVES sur un dossier qui contient solera-v{version}-linux-x64.tar.gz et son SHA256SUMS.",
    wslMenu: 'Distribution WSL',
    wslDefault: '{distribution} (par défaut)',
    wslSwitch: 'Faire tourner Solera dans {distribution} ?',
    wslSwitchDetail:
      "Solera redémarre dans cette distribution, avec les projets et les conversations qui y sont. Ceux de la distribution actuelle restent où ils sont.",
  },
} as const

export function text(key: keyof (typeof MESSAGES)['en'], values: Record<string, string> = {}): string {
  const messages = app.getLocale().toLowerCase().startsWith('fr') ? MESSAGES.fr : MESSAGES.en
  return messages[key].replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? '')
}
