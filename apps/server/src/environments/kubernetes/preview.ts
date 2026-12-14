import { posix } from 'node:path'
import type { ForwardedPortDto } from '@solera/protocol'
import { attributesFor, boundSockets, type PortsConfig } from '../devcontainer/ports.js'
import { KubeError, type KubeApi } from './api.js'
import { externalConnections } from '../idle.js'
import { INSTANCE_LABEL, MANAGED_BY_LABEL, PROJECT_LABEL } from './spec.js'

/** Le rythme de la détection, comme pour le dev container Docker : un `pnpm dev` doit apparaître sans attendre. */
const POLL_MS = 3000

/**
 * La variable par laquelle Vite (≥ 6) accepte un nom d'hôte de plus que ceux de sa
 * configuration. Sans elle, il refuse les requêtes adressées à la machine du tailnet.
 */
export const VITE_ALLOWED_HOSTS = '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS'

/** Ce que l'aperçu sait d'un Service, tel que l'API et l'opérateur Tailscale le décrivent. */
export interface ServiceObject {
  metadata: { name: string }
  status?: {
    loadBalancer?: { ingress?: { hostname?: string; ip?: string }[] }
    conditions?: { type?: string; status?: string; reason?: string; message?: string }[]
  }
}

/**
 * Le nom de machine de l'aperçu d'un projet sur le tailnet : `<dossier>-dev`, en
 * étiquette DNS. Deux projets du même nom en auront deux : Tailscale suffixe le second.
 */
export function previewHostnameOf(workspacePath: string): string {
  const base = posix
    .basename(workspacePath)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 59)
    .replace(/-+$/, '')
  return `${base || 'project'}-dev`
}

/** Une adresse de la boucle locale : un serveur qui n'écoute que là ne se joint pas par le Service. */
function loopback(address: string): boolean {
  return address === '::1' || address.startsWith('127.')
}

/**
 * Ce que l'aperçu publie : les ports de `forwardPorts`, puis ceux qui écoutent sur une
 * adresse que le Service atteint (toutes, ou celle du pod). Un serveur qui n'écoute que
 * sur la boucle locale est mis à part : il faut le lancer sur toutes les adresses
 * (`vite --host`). `onAutoForward: ignore` écarte un port détecté.
 */
export function previewPorts(config: PortsConfig, procNet: string): { published: number[]; loopbackOnly: number[]; detected: Set<number> } {
  const declared = config.forward.filter((entry) => entry.host === 'localhost').map((entry) => entry.port)
  const exposed = new Set<number>()
  const bound = new Set<number>()
  for (const { port, address } of boundSockets(procNet)) {
    if (attributesFor(config, port).onAutoForward === 'ignore' && !declared.includes(port)) continue
    bound.add(port)
    if (!loopback(address)) exposed.add(port)
  }
  const published = [...new Set([...declared, ...exposed])].sort((a, b) => a - b)
  const loopbackOnly = [...bound].filter((port) => !exposed.has(port) && !declared.includes(port)).sort((a, b) => a - b)
  const detected = new Set([...exposed].filter((port) => !declared.includes(port)))
  return { published, loopbackOnly, detected }
}

/** Ce qu'il faut pour écrire le Service d'aperçu d'un pod. */
export interface PreviewPlan {
  name: string
  namespace: string
  instance: string
  projectId: string
  hostname: string
  tag: string
  /** Le pod : le Service lui appartient, et disparaît avec lui. */
  owner: { name: string; uid: string }
  ports: number[]
}

export function servicePorts(ports: number[]): { name: string; port: number; targetPort: number; protocol: 'TCP' }[] {
  return ports.map((port) => ({ name: `tcp-${port}`, port, targetPort: port, protocol: 'TCP' }))
}

/**
 * Le Service qui publie les ports d'un pod sur le tailnet (ADR 0002, #309) : un
 * LoadBalancer de l'opérateur Tailscale, en TCP brut, pour que les WebSockets de la HMR
 * passent. Ce que l'admission de `solera-envs` permet, et rien de plus : la classe
 * `tailscale`, pas de node port, le nom de machine et le seul tag `tag:solera-dev`.
 */
export function previewServiceManifest(plan: PreviewPlan): Record<string, unknown> {
  return {
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: plan.name,
      namespace: plan.namespace,
      labels: { [MANAGED_BY_LABEL]: 'solera', [INSTANCE_LABEL]: plan.instance, [PROJECT_LABEL]: plan.projectId },
      annotations: { 'tailscale.com/hostname': plan.hostname, 'tailscale.com/tags': plan.tag },
      ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: plan.owner.name, uid: plan.owner.uid }],
    },
    spec: {
      type: 'LoadBalancer',
      loadBalancerClass: 'tailscale',
      allocateLoadBalancerNodePorts: false,
      selector: { [INSTANCE_LABEL]: plan.instance, [PROJECT_LABEL]: plan.projectId },
      ports: servicePorts(plan.ports),
    },
  }
}

/** Le nom de la machine du tailnet, quand l'opérateur l'a donné, et ce qui l'empêche sinon. */
export function previewStatusOf(service: ServiceObject | null): { host: string | null; failure: string | null } {
  const host = service?.status?.loadBalancer?.ingress?.find((entry) => entry.hostname)?.hostname ?? null
  const condition = service?.status?.conditions?.find((entry) => entry.type === 'TailscaleProxyReady')
  const failure = !host && condition?.status === 'False' ? condition.message || condition.reason || 'The Tailscale proxy is not ready.' : null
  return { host, failure }
}

/** Le pod suivi par l'aperçu. */
export interface PreviewTarget {
  projectId: string
  workspacePath: string
  pod: { name: string; uid: string }
  ports: PortsConfig
  /** Les tables `/proc/net/tcp*` du pod. */
  readSockets(): Promise<string>
}

interface Watch {
  target: PreviewTarget
  timer: NodeJS.Timeout | null
  stopped: boolean
  applied: number[]
  loopbackOnly: number[]
  detected: Set<number>
  host: string | null
  failure: string | null
  /** Le dernier relevé où quelqu'un, hors du pod, était branché sur un port publié (#741). */
  usedAt: number | null
  /** Le dernier relevé voyait-il quelqu'un branché ? */
  usedNow: boolean
}

/**
 * L'aperçu des serveurs de dev des pods sur le tailnet (ADR 0002, #309). Pour chaque pod
 * qui tourne, Solera relève ses ports et tient à jour un Service à son nom : créé au
 * premier port, ses ports ajoutés et retirés à mesure, supprimé quand il n'en reste
 * aucun. Le Service appartient au pod : le supprimer emporte l'aperçu.
 */
export class PodPreviews {
  private readonly watches = new Map<string, Watch>()

  constructor(
    private readonly api: KubeApi,
    private readonly namespace: string,
    private readonly instance: string,
    private readonly tag: string,
    private readonly pollMs = POLL_MS,
  ) {}

  /** Suit le pod d'un projet ; remplace le suivi d'un pod précédent. */
  watch(target: PreviewTarget): void {
    const known = this.watches.get(target.projectId)
    if (known?.target.pod.uid === target.pod.uid) return
    this.unwatch(target.projectId)
    const watch: Watch = { target, timer: null, stopped: false, applied: [], loopbackOnly: [], detected: new Set(), host: null, failure: null, usedAt: null, usedNow: false }
    this.watches.set(target.projectId, watch)
    void this.tick(watch)
  }

  /** Cesse de suivre un projet. Son Service part avec son pod. */
  unwatch(projectId: string): void {
    const watch = this.watches.get(projectId)
    if (!watch) return
    watch.stopped = true
    if (watch.timer) clearTimeout(watch.timer)
    this.watches.delete(projectId)
  }

  /** Les ports publiés du pod d'un projet, et l'adresse de chacun sur le tailnet. */
  list(projectId: string): ForwardedPortDto[] {
    const watch = this.watches.get(projectId)
    if (!watch) return []
    const entry = (port: number, published: boolean): ForwardedPortDto => {
      const attributes = attributesFor(watch.target.ports, port)
      const protocol = attributes.protocol ?? 'http'
      const host = published ? watch.host : null
      return {
        containerPort: port,
        host: null,
        hostPort: host ? port : null,
        label: attributes.label ?? null,
        protocol,
        source: !published || watch.detected.has(port) ? 'detected' : 'config',
        remapped: false,
        error: !published
          ? { code: 'loopback_only', detail: '' }
          : watch.failure && !host
            ? { code: 'preview_failed', detail: watch.failure }
            : null,
        url: host ? `${protocol}://${host}:${port}/` : null,
      }
    }
    return [...watch.applied.map((port) => entry(port, true)), ...watch.loopbackOnly.map((port) => entry(port, false))].sort(
      (a, b) => a.containerPort - b.containerPort,
    )
  }

  /** Le pod du projet est-il suivi ? Un serveur redémarré ne suit les pods qu'il retrouve qu'une fois adoptés. */
  watching(projectId: string): boolean {
    return this.watches.has(projectId)
  }

  /** Le dernier relevé de l'aperçu du pod d'un projet voyait-il quelqu'un branché dessus ? */
  inUse(projectId: string): boolean {
    return this.watches.get(projectId)?.usedNow ?? false
  }

  /** Le dernier moment où l'aperçu du pod d'un projet servait quelqu'un ; null s'il n'a servi personne. */
  usedAt(projectId: string): number | null {
    return this.watches.get(projectId)?.usedAt ?? null
  }

  private async tick(watch: Watch): Promise<void> {
    try {
      await this.sync(watch)
    } catch (err) {
      watch.failure = err instanceof KubeError ? `Kubernetes answered ${err.status}: ${err.message}` : (err as Error).message
    }
    if (!watch.stopped) {
      watch.timer = setTimeout(() => void this.tick(watch), this.pollMs)
      watch.timer.unref()
    }
  }

  private async sync(watch: Watch): Promise<void> {
    const { target } = watch
    const sockets = await target.readSockets()
    const { published, loopbackOnly, detected } = previewPorts(target.ports, sockets)
    if (watch.stopped) return
    watch.usedNow = externalConnections(sockets, watch.applied) > 0
    if (watch.usedNow) watch.usedAt = Date.now()
    watch.loopbackOnly = loopbackOnly
    watch.detected = detected
    const name = target.pod.name
    const path = `/api/v1/namespaces/${this.namespace}/services/${name}`
    if (!sameList(published, watch.applied)) {
      if (published.length === 0) {
        await this.api.request('DELETE', path, undefined, { missingOk: true })
      } else {
        // Le propriétaire aussi : un Service resté d'un pod précédent passe au nouveau, au lieu d'être emporté avec l'ancien.
        const patch = {
          metadata: { ownerReferences: [{ apiVersion: 'v1', kind: 'Pod', name: target.pod.name, uid: target.pod.uid }] },
          spec: { ports: servicePorts(published) },
        }
        const patched = await this.api.request('PATCH', path, patch, { missingOk: true, contentType: 'application/merge-patch+json' })
        if (!patched) {
          const manifest = previewServiceManifest({
            name,
            namespace: this.namespace,
            instance: this.instance,
            projectId: target.projectId,
            hostname: previewHostnameOf(target.workspacePath),
            tag: this.tag,
            owner: target.pod,
            ports: published,
          })
          await this.api.request('POST', `/api/v1/namespaces/${this.namespace}/services`, manifest)
        }
      }
      watch.applied = published
    }
    if (published.length === 0) {
      watch.host = null
      watch.failure = null
      return
    }
    const service = await this.api.request<ServiceObject>('GET', path, undefined, { missingOk: true })
    // Supprimé sous lui : recréé au prochain relevé.
    if (!service) watch.applied = []
    const status = previewStatusOf(service)
    watch.host = status.host
    watch.failure = status.failure
  }
}

function sameList(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index])
}
