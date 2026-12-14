import type { ExecutionEnvironment } from '@solera/protocol'
import { passedEnv } from '../environments/devcontainer/environment.js'
import { HostEnvironment } from '../environments/host.js'
import type { ExecRequest, ExecResult, PtyRequest, SpawnRequest } from '../environments/provider.js'
import type { Process, PtyProcess } from '../environments/process.js'

/**
 * L'environnement d'un hôte de runner lancé **dans** un pod ou un conteneur (#653) : ses
 * runners y lancent leurs CLI en local, comme sur la machine, mais l'environnement reste
 * celui du conteneur.
 *
 * Les chemins que le serveur envoie sont déjà ceux que le conteneur voit : il monte les
 * dossiers des sessions au même chemin que l'hôte. L'adresse du MCP de Solera aussi : le
 * serveur la calcule pour l'environnement de la session. Reste ce que les runners
 * composent eux-mêmes : leur environnement de process part de celui de l'hôte de
 * runner, auquel ils ajoutent ce que le serveur leur a passé (`processEnv`). De celui-ci,
 * ce qui décrit la machine du serveur (HOME, PATH, USER…) ne traverse pas, comme par
 * `docker exec` avant lui.
 */
export class InsideEnvironment extends HostEnvironment {
  constructor(
    override readonly environment: ExecutionEnvironment,
    /** L'environnement de l'hôte de runner ; un test en passe un autre. */
    private readonly own: NodeJS.ProcessEnv = process.env,
  ) {
    super()
  }

  override spawn(request: SpawnRequest): Process {
    return super.spawn(this.inside(request))
  }

  override spawnPty(request: PtyRequest): PtyProcess {
    return super.spawnPty(this.inside(request))
  }

  override exec(request: ExecRequest): Promise<ExecResult> {
    return super.exec(this.inside(request))
  }

  private inside<T extends SpawnRequest>(request: T): T {
    return { ...request, env: insideEnv(request.env, this.own) }
  }
}

/** L'environnement de l'hôte, plus ce que la demande y ajoute, sans ce qui ne vaut que pour la machine du serveur. */
export function insideEnv(env: NodeJS.ProcessEnv | undefined, own: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...own, ...passedEnv(env, own) }
}
