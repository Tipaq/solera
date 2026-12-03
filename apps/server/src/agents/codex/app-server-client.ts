import type {
  ClientRequest,
  InitializeParams,
  InitializeResponse,
  RequestId,
} from '@solera/codex-bindings'
import type { EnvironmentProvider } from '../../environments/provider.js'
import { JsonRpcStdioClient } from '../json-rpc-stdio.js'

/**
 * Méthodes et paramètres tirés de l'union générée : un nom de méthode inexistant ou
 * des paramètres du mauvais type ne compilent pas. Le protocole ne se retranscrit
 * donc jamais à la main, il se cite.
 *
 * Les types de réponse ne sont pas indexés par méthode dans les bindings, l'appelant
 * les précise donc explicitement (`call<ModelListResponse>(...)`).
 */
export type CodexMethod = ClientRequest['method']
export type CodexParams<M extends CodexMethod> = Extract<ClientRequest, { method: M }>['params']

/**
 * Client JSON-RPC de `codex app-server`, sur le transport commun.
 *
 * Volontairement minimal et sans logique métier : le runner s'appuie dessus pour les
 * tours de conversation, le catalogue de modèles s'en sert pour un simple
 * `model/list`. Les types des paramètres viennent des bindings générés, jamais d'une
 * transcription à la main du protocole.
 */

/** Conserve le code RPC : un refus du CLI n'est pas une panne de transport. */
export { JsonRpcError as CodexRpcError } from '../json-rpc-stdio.js'

export interface CodexClientOptions {
  binary: string
  /** Où lancer `codex app-server` : l'environnement de la session, ou celui du CLI pour une sonde. */
  environment: EnvironmentProvider
  cwd?: string
  env?: NodeJS.ProcessEnv
  /** Notifications serveur (`item/started`, `turn/completed`...). */
  onNotification?: (method: string, params: unknown) => void
  /** Requêtes serveur à répondre, dont les demandes d'approbation. */
  onServerRequest?: (method: string, params: unknown, requestId: RequestId) => Promise<unknown>
  /** Voir `JsonRpcStdioOptions.onExit`. */
  onExit?: (code: number | null, stderrTail: string) => void
}

export class CodexAppServerClient extends JsonRpcStdioClient {
  constructor(options: CodexClientOptions) {
    super({
      label: 'codex',
      binary: options.binary,
      args: ['app-server'],
      environment: options.environment,
      cwd: options.cwd,
      env: options.env,
      onNotification: (method, params) => {
        // Le serveur peut retirer une question pendant que l'utilisateur la lit.
        if (method === 'serverRequest/resolved') {
          const resolved = params as { requestId?: RequestId } | undefined
          if (resolved?.requestId !== undefined) this.abandonRequest(resolved.requestId)
        }
        options.onNotification?.(method, params)
      },
      onRequest: options.onServerRequest,
      onExit: options.onExit,
    })
  }

  call<T, M extends CodexMethod = CodexMethod>(method: M, params: CodexParams<M>): Promise<T> {
    return this.request<T>(method, params)
  }

  /**
   * Appel d'une méthode ou d'un champ que `experimentalApi` débloque.
   *
   * `codex app-server generate-ts` n'exporte pas ces méthodes, donc elles ne sont pas
   * dans l'union générée et `call` les refuserait. Le nom est explicite pour que ce
   * contournement reste visible : tout ce qui passe par ici est susceptible de
   * disparaître à la prochaine version du CLI, contrairement au reste du protocole,
   * dont la dérive est détectée par `pnpm codex:types:check`.
   */
  callExperimental<T>(method: string, params: unknown): Promise<T> {
    return this.request<T>(method, params)
  }

  async initialize(clientInfo: InitializeParams['clientInfo']): Promise<InitializeResponse> {
    const result = await this.call<InitializeResponse, 'initialize'>('initialize', {
      clientInfo,
      // `experimentalApi` conditionne le mode de collaboration : sans elle,
      // `turn/start.collaborationMode` est rejeté et le mode Plan est inatteignable.
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        extensions: { 'openai/form': {} },
      },
    })
    this.notify('initialized', {})
    return result
  }
}
