import { ContainerRefusal } from '../../devcontainer/refusal.js'
import type { ExecRequest, ExecResult } from '../../provider.js'
import type { Endpoint } from './policy.js'

/**
 * La coupure du réseau direct d'une session `sealed` dans un conteneur ou un pod (#412,
 * #740) : on ne lance l'agent qu'une fois vérifié, de l'intérieur, que l'environnement ne
 * joint plus en direct une adresse qu'il joignait pendant sa préparation.
 */

/**
 * L'environnement joint-il `$0:$1` en direct ? 0 : oui ; 1 : non (refusé, rien ne
 * répond, ou un nom qui ne se résout pas : `$0` est une IP, mais un échec de DNS ne
 * compte jamais pour une connexion) ; 2 : aucun outil pour le dire. Avec ce que l'image
 * a : curl, wget, bash, python3, node.
 */
export const DIRECT_PROBE = [
  'h=$0; p=$1',
  'if command -v curl >/dev/null 2>&1; then curl -s -o /dev/null --max-time 2 "http://$h:$p/"; c=$?; [ $c -eq 6 ] || [ $c -eq 7 ] || [ $c -eq 28 ] && exit 1; exit 0; fi',
  'if command -v wget >/dev/null 2>&1; then wget -q -T 2 -t 1 -O /dev/null "http://$h:$p/"; [ $? -eq 4 ] && exit 1; exit 0; fi',
  'if command -v bash >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1; then timeout 2 bash -c "exec 3<>/dev/tcp/$h/$p" 2>/dev/null && exit 0; exit 1; fi',
  'if command -v python3 >/dev/null 2>&1; then python3 -c "import socket,sys; socket.create_connection((sys.argv[1], int(sys.argv[2])), 2)" "$h" "$p" 2>/dev/null && exit 0; exit 1; fi',
  'if command -v node >/dev/null 2>&1; then node -e "const s=require(\'net\').connect(+process.argv[2],process.argv[1],()=>process.exit(0));s.on(\'error\',()=>process.exit(1));setTimeout(()=>process.exit(1),2000)" "$h" "$p" && exit 0; exit 1; fi',
  'exit 2',
].join('\n')

/** Combien de temps on attend que la coupure s'applique. */
export const CUTOFF_TIMEOUT_MS = 30_000

/** Ce qu'on dit quand la coupure ne se vérifie pas : l'image n'a pas d'outil, ou le réseau direct reste. */
export interface CutoffRefusals {
  unverifiable: string
  notEnforced: string
}

/**
 * Attend que l'environnement ne joigne plus `probe` en direct. Une adresse encore jointe
 * au bout du délai, ou une image sans aucun outil pour le vérifier, refuse la session :
 * jamais un `sealed` qui ne l'est pas.
 */
export async function untilCutOff(
  environment: { exec(request: ExecRequest): Promise<ExecResult> },
  probe: Endpoint,
  refusals: CutoffRefusals,
  timeoutMs = CUTOFF_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const result = await environment.exec({ command: '/bin/sh', args: ['-c', DIRECT_PROBE, probe.host, String(probe.port)], timeoutMs: 10_000 })
    if (result.code === 1) return
    if (result.code === 2) throw new ContainerRefusal('sealed_unverifiable', refusals.unverifiable)
    if (Date.now() > deadline) throw new ContainerRefusal('sealed_not_enforced', refusals.notEnforced)
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}
