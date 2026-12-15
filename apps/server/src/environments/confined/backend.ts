import type { ConfinementPlan } from './plan.js'

/** Le home et le tmp privés d'un bac à sable, sur l'hôte. Effacés à sa fermeture. */
export interface PrivateDirs {
  root: string
  home: string
  tmp: string
}

/** Un lancement, tel que l'appelant le demande, avec l'environnement déjà filtré. */
export interface Launch {
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string>
}

/** Pourquoi le confinement natif ne peut pas démarrer ici, et quoi lancer pour y remédier. */
export interface Unavailable {
  /** Le code d'erreur, traduit par l'interface. */
  code:
    | 'confinement_platform'
    | 'confinement_bwrap_missing'
    | 'confinement_bwrap_too_old'
    | 'confinement_userns_blocked'
    | 'confinement_macos_too_old'
    | 'confinement_seatbelt_nested'
    | 'confinement_socat_missing'
    | 'confinement_failed'
  /** La commande à lancer, ou le paquet à installer. */
  fix?: string
  /** Ce que l'outil a dit. */
  detail?: string
}

/**
 * Le réseau d'un lancement `sealed` (#412) : aucune interface hors de la boucle locale,
 * et un relais (socat) qui y sert le proxy de la session, joint par un socket Unix de
 * l'hôte monté en lecture seule.
 */
export interface SealedLaunch {
  /** Le socket Unix de l'hôte qui mène au proxy de la session. */
  socket: string
  /** Le dossier lisible qui porte ce socket et les fichiers de confiance. */
  dir: string
  /** Le chemin absolu de socat sur l'hôte. */
  socat: string
  /** Le port de la boucle locale du bac à sable où le relais écoute. */
  port: number
}

/**
 * Le moteur d'un confinement natif : srt, qui pilote bwrap sous Linux et WSL, seatbelt
 * sous macOS (#415). `name` est le mécanisme du système, celui que Services affiche.
 */
export interface Backend {
  name: 'bwrap' | 'seatbelt'
  /** Déjà lisibles dans tout bac à sable : la chaîne d'outils les ignore. */
  coveredRoots: readonly string[]
  /** Toujours cachés, même nommés par le `PATH`. */
  deniedRoots: readonly string[]
  /**
   * La commande qui lance `launch` confiné. `extraReadable` : les racines
   * d'installation des exécutables de ce lancement. `detached` : le processus a son
   * propre groupe, que la fermeture tue en entier. `line` : la commande de srt seule,
   * pour qui la tient sous son propre shell (l'hôte de runner d'une session, #732). Le
   * home et le tmp privés y sont vus à leur chemin d'hôte.
   */
  wrap(
    plan: ConfinementPlan,
    dirs: PrivateDirs,
    launch: Launch,
    extraReadable: readonly string[],
    /** Absent : le réseau de l'hôte, partagé (`workspace`). */
    sealed?: SealedLaunch,
  ): Promise<{ command: string; args: string[]; detached: boolean; line: string }>
  /** Après la fin de chaque lancement, réussi ou non. */
  done(): void
}
