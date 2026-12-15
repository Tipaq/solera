import type { ExecRequest, ExecResult } from '../../provider.js'
import type { Endpoint } from './policy.js'
import type { TrustFiles } from './proxy.js'

/**
 * Ce qu'un conteneur ou un pod `sealed` reçoit de sa session (#412, #740) : la CA dans
 * son tmp, et les adresses du serveur réécrites vers le MCP tel que le proxy le joint.
 */

/** Où un conteneur ou un pod `sealed` lit la CA de sa session : son tmp, à lui seul. */
export const SEALED_TRUST_DIR = '/tmp/solera-sealed'

/** Copie la CA de la session et le paquet d'autorités dans l'environnement ; rend leurs chemins vus de l'intérieur. */
export async function installTrust(
  environment: { exec(request: ExecRequest): Promise<ExecResult>; copyIn(hostPath: string, insidePath: string): Promise<void> },
  trust: TrustFiles,
): Promise<TrustFiles> {
  await environment.exec({ command: '/bin/sh', args: ['-c', `mkdir -p ${SEALED_TRUST_DIR}`], timeoutMs: 30_000 })
  const inside = { ca: `${SEALED_TRUST_DIR}/ca.crt`, bundle: `${SEALED_TRUST_DIR}/ca-bundle.crt` }
  await environment.copyIn(trust.ca, inside.ca)
  await environment.copyIn(trust.bundle, inside.bundle)
  return inside
}

/** `url`, à l'adresse du MCP tel que le proxy le joint ; un IPv6 entre crochets. */
export function atEndpoint(url: string, endpoint: Endpoint): string {
  const parsed = new URL(url)
  parsed.hostname = endpoint.host.includes(':') ? `[${endpoint.host.replace(/^\[(.*)\]$/u, '$1')}]` : endpoint.host
  parsed.port = String(endpoint.port)
  return parsed.toString()
}
