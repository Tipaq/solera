import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import type * as NodePty from 'node-pty'

/**
 * `node-pty`, tel que le bundle de l'hôte le charge (#637) : `tsup.runner-host.config.ts`
 * fait pointer chaque `import 'node-pty'` du bundle ici.
 *
 * Dans un pod ou un conteneur, il n'y a ni `node_modules` ni compilateur : le bundle
 * porte sous `pty/<cible>/` le paquet `@homebridge/node-pty-prebuilt-multiarch` avec le
 * module natif de chaque cible Linux (glibc et musl, x64 et arm64), en N-API, donc pour
 * n'importe quelle version de Node. Son propre chargeur ne distingue pas musl de glibc :
 * chaque cible a son dossier, le module natif rangé là où il le cherche d'abord.
 *
 * Sur la machine du serveur, l'hôte garde le `node-pty` des `node_modules`, s'il le
 * trouve ; un hôte lancé dans un environnement demande le module du bundle d'abord.
 */

let preferBundled = false
let loaded: typeof NodePty | null = null

/** Appelé par `main.ts` quand le serveur l'a lancé dans un environnement. */
export function preferBundledPty(): void {
  preferBundled = true
}

/** `linux-x64`, `linux-musl-arm64` : le nom des dossiers de prébuilds du paquet. */
export function ptyTarget(platform: string = process.platform, arch: string = process.arch, musl: boolean = isMusl()): string {
  return musl ? `${platform}-musl-${arch}` : `${platform}-${arch}`
}

function isMusl(): boolean {
  if (process.platform !== 'linux') return false
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
  return !report?.header?.glibcVersionRuntime
}

function load(): typeof NodePty {
  if (loaded) return loaded
  // Ni `require` ni un nom littéral : esbuild ne doit pas résoudre ces chargements.
  const load = createRequire(import.meta.url)
  const bundled = fileURLToPath(new URL(`./pty/${ptyTarget()}/`, import.meta.url))
  const nodePty = ['node', 'pty'].join('-')
  const candidates = preferBundled ? [bundled, nodePty] : [nodePty, bundled]
  const errors: string[] = []
  for (const candidate of candidates) {
    if (candidate === bundled && !existsSync(bundled)) {
      errors.push(`${bundled} absent`)
      continue
    }
    try {
      loaded = load(candidate) as typeof NodePty
      return loaded
    } catch (err) {
      errors.push(`${candidate} : ${(err as Error).message}`)
    }
  }
  throw new Error(`No pseudo-terminal module for ${ptyTarget()}: ${errors.join(' ; ')}`)
}

export const spawn: typeof NodePty.spawn = (file, args, options) => load().spawn(file, args, options)
