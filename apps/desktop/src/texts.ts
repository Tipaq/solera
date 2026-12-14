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
