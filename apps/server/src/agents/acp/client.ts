import type { InitializeRequest, InitializeResponse } from '@agentclientprotocol/sdk'
import type { EnvironmentProvider } from '../../environments/provider.js'
import { JsonRpcStdioClient } from '../json-rpc-stdio.js'

/**
 * Client de l'Agent Client Protocol (ACP), sur le transport JSON-RPC commun : le
 * protocole qu'un éditeur comme Zed parle aux agents, et que Grok Build expose par
 * `grok agent stdio`.
 *
 * Écrit à la main plutôt que par la `ClientSideConnection` du SDK officiel, dont seuls
 * les types sont repris : le SDK valide chaque message entrant avec son schéma zod, et
 * un agent qui ajoute ses propres variantes de `session/update` (Grok en publie sous
 * `_x.ai/…`) verrait ces messages rejetés au lieu d'être montrés une fois en notice. Le
 * même parti que pour `codex app-server` : un transport minimal, sans logique métier,
 * et le runner décide de ce qui se traduit.
 */

/** Conserve le code RPC : un refus de l'agent n'est pas une panne de transport. */
export { JsonRpcError as AcpRpcError } from '../json-rpc-stdio.js'

export interface AcpClientOptions {
  /** Nom court du CLI, pour préfixer ce qu'il écrit sur stderr dans les logs. */
  label: string
  binary: string
  /** Où lancer l'agent : l'environnement de la session, ou celui du CLI pour une sonde. */
  environment: EnvironmentProvider
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Notifications de l'agent (`session/update`, et ses extensions `_…`). */
  onNotification?: (method: string, params: unknown) => void
  /**
   * Requêtes de l'agent à répondre : `session/request_permission`, et tout ce que le
   * client n'a pas déclaré savoir faire. Une exception devient une erreur RPC.
   */
  onRequest?: (method: string, params: unknown) => Promise<unknown>
  /** Voir `JsonRpcStdioOptions.onExit`. */
  onExit?: (code: number | null, stderrTail: string) => void
}

export class AcpClient extends JsonRpcStdioClient {
  constructor(options: AcpClientOptions) {
    super(options)
  }

  /**
   * Poignée de main. Le client ne déclare ni système de fichiers ni terminal : l'agent
   * garde ses propres outils, qui lisent et écrivent sur le disque du serveur, là même
   * où Solera les lirait pour lui. Les déléguer ne ferait que doubler le trajet.
   */
  initialize(clientInfo: { name: string; title?: string; version: string }): Promise<InitializeResponse> {
    const params: InitializeRequest = {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo,
    }
    return this.request<InitializeResponse>('initialize', params)
  }
}
