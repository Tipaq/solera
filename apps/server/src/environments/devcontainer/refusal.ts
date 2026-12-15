/** Le refus d'un dev container `sealed` sous Docker Desktop, au résolveur (macOS) comme au démarrage (WSL). */
export const SEALED_DOCKER_DESKTOP =
  "A sealed dev container needs Docker Engine: under Docker Desktop, Solera's server runs outside Docker's virtual machine and cannot serve the session's proxy on its internal network."

/** Pourquoi un conteneur ne peut pas servir : l'interface le traduit par son code. */
export class ContainerRefusal extends Error {
  constructor(
    readonly code:
      | 'devcontainer_missing'
      | 'devcontainer_docker_missing'
      | 'devcontainer_cli_missing'
      | 'devcontainer_failed'
      | 'devcontainer_foreign'
      | 'devcontainer_host_unreachable'
      | 'devcontainer_arch'
      | 'devcontainer_unconfined'
      | 'devcontainer_paths'
      /** Le `devcontainer.json` du dépôt n'a pas la confiance du propriétaire, ou a changé depuis (#402). */
      | 'devcontainer_untrusted'
      /** Fournisseur « pod » : une image à construire, que le cluster ne construit pas (ADR 0002). */
      | 'devcontainer_prebuild'
      /** Un CLI que les pods ne portent pas encore (#312). */
      | 'pod_agent_unsupported'
      /** Un pod `sealed` qui joint encore le réseau en direct, ou qu'on ne peut pas vérifier (#412). */
      | 'sealed_not_enforced'
      | 'sealed_unverifiable'
      /** Un cluster dont le chart ne pose pas ce qu'il faut à un pod `sealed` (#746), nommé (#753). */
      | 'sealed_settings_missing'
      /** Un dev container `sealed` sous Docker Desktop, que le serveur ne joint pas sur un réseau interne (#740). */
      | 'sealed_docker_desktop',
    message: string,
    /** Ce que la traduction du code demande en plus du message, qui fait `detail`. */
    readonly params: Record<string, string> = {},
  ) {
    super(message)
    this.name = 'ContainerRefusal'
  }
}
