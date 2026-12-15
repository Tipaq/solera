import type { ExecutionEnvironment } from '@solera/protocol'
import { HostEnvironment } from '../environments/host.js'

/**
 * L'environnement d'un hôte de runner lancé **dans** un pod ou un conteneur (#653) : ses
 * runners y lancent leurs CLI en local, comme sur la machine, mais lisent l'environnement
 * d'exécution du conteneur (Codex y lit le confinement).
 *
 * Les chemins que le serveur envoie sont déjà ceux que le conteneur voit : il monte les
 * dossiers des sessions au même chemin que l'hôte. L'adresse du MCP de Solera aussi : le
 * serveur la calcule pour l'environnement de la session. Leurs CLI reçoivent
 * l'environnement de l'hôte de runner, plus ce que le serveur leur passe (`processEnv`),
 * qui ne porte rien de la machine du serveur (ni HOME ni PATH) : tel quel.
 */
export class InsideEnvironment extends HostEnvironment {
  constructor(override readonly environment: ExecutionEnvironment) {
    super()
  }
}
