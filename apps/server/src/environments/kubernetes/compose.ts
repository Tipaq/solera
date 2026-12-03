import { readFileSync } from 'node:fs'
import { dirname, isAbsolute, posix, resolve } from 'node:path'
import { parse } from 'yaml'
import { composeFilesOf } from '../devcontainer/containers.js'
import { ContainerRefusal } from '../devcontainer/refusal.js'

/**
 * La configuration docker-compose d'un dev container, résolue sans Docker (ADR 0002,
 * #311) : le pod de Solera n'a pas `docker compose config`. On en lit ce que le pod
 * sait faire tourner, à la manière de compose : les fichiers fusionnés dans l'ordre,
 * les `${VAR}` pris dans le `.env` du projet (jamais dans l'environnement de Solera),
 * les chemins relatifs résolus contre le dossier du premier fichier.
 */

/** Un volume d'un service : nommé, anonyme, un dossier de l'hôte ou un tmpfs. */
export interface ComposeVolume {
  type: 'volume' | 'bind' | 'tmpfs'
  /** Le nom d'un volume nommé, le chemin absolu d'un dossier de l'hôte ; null pour un volume anonyme ou un tmpfs. */
  source: string | null
  target: string
  readOnly: boolean
}

/** Ce qu'on lit d'un service docker-compose. */
export interface ComposeService {
  name: string
  image: string | null
  /** Le service construit son image (`build`) : le cluster ne construit pas. */
  build: boolean
  /** `entrypoint`, devenu la commande du conteneur. */
  entrypoint: string[] | null
  /** `command`, devenu ses arguments. */
  command: string[] | null
  /** `env_file` puis `environment` : le second passe toujours au-dessus, quel que soit le fichier qui le dit. */
  environment: Record<string, string>
  /** Ce que disent les `env_file`, à part tant que les fichiers se fusionnent. */
  envFile: Record<string, string>
  /** `restart: "no"` ou `on-failure` : un service ponctuel, qui sort une fois son travail fait. */
  oneShot: boolean
  workingDir: string | null
  user: string | null
  volumes: ComposeVolume[]
  /** Les ports du conteneur, de `ports` et `expose` : ceux que le service ouvre. */
  ports: number[]
  /** Les autres noms sous lesquels on le joint : `container_name`, `hostname`, alias de réseau. */
  aliases: string[]
  /** `mem_limit` ou `deploy.resources.limits.memory`, en octets. */
  memoryBytes: number | null
  dependsOn: string[]
  profiles: string[]
}

/** Les services d'un dev container docker-compose : le sien, et ceux qui tournent avec. */
export interface DevcontainerCompose {
  dev: ComposeService
  services: ComposeService[]
}

/**
 * Lit les fichiers docker-compose d'un `devcontainer.json` et rend le service du dev
 * container (`service`) et ceux qui tournent avec lui : `runServices`, sinon tous ceux
 * sans profil, avec leurs dépendances. Refuse, en disant quoi faire, ce que le pod ne
 * peut pas démarrer.
 */
export function devcontainerComposeOf(configuration: unknown, configPath: string): DevcontainerCompose {
  const files = composeFilesOf(configuration, configPath)
  if (files.length === 0) {
    throw new ContainerRefusal('devcontainer_failed', 'The "dockerComposeFile" of this devcontainer.json names no file: give it the path of a docker-compose file, or a list of them.')
  }
  const { service, runServices } = (configuration ?? {}) as { service?: unknown; runServices?: unknown }
  if (typeof service !== 'string' || service === '') {
    throw new ContainerRefusal('devcontainer_failed', 'This devcontainer.json names docker-compose files but no "service" to run the dev container in.')
  }
  const texts = files.map((path) => {
    try {
      return { path, content: readFileSync(path, 'utf8') }
    } catch (err) {
      throw new ContainerRefusal('devcontainer_failed', `The docker-compose file ${path} cannot be read: ${(err as Error).message}`)
    }
  })
  const directory = dirname(files[0]!)
  const env = dotenvOf(readOptional(posix.join(directory, '.env')) ?? '')
  const all = parseCompose(texts, env, directory)
  const only = Array.isArray(runServices) ? runServices.filter((name): name is string => typeof name === 'string') : null
  return selectServices(all, service, only)
}

/** Le service du dev container et ceux qui démarrent avec, dépendances comprises. */
export function selectServices(all: Map<string, ComposeService>, service: string, only: string[] | null): DevcontainerCompose {
  const dev = all.get(service)
  if (!dev) throw new ContainerRefusal('devcontainer_failed', `The docker-compose files have no service "${service}", the one this devcontainer.json runs in.`)
  const prebuild = 'Build its image in CI (devcontainers/ci), push it to a registry and name it in "image": the cluster only pulls images, it does not build them.'
  if (dev.build) throw new ContainerRefusal('devcontainer_prebuild', `The docker-compose service "${service}" of the dev container builds its image. ${prebuild}`)
  if (!dev.image) throw new ContainerRefusal('devcontainer_prebuild', `The docker-compose service "${service}" of the dev container names no "image".`)
  const wanted = only ?? [...all.values()].filter((entry) => entry.profiles.length === 0).map((entry) => entry.name)
  const selected: string[] = []
  const visit = (name: string, from: string | null) => {
    if (name === service || selected.includes(name)) return
    const entry = all.get(name)
    if (!entry) {
      throw new ContainerRefusal('devcontainer_failed', `The docker-compose service "${name}"${from ? `, which "${from}" depends on,` : ''} does not exist.`)
    }
    selected.push(name)
    for (const dependency of entry.dependsOn) visit(dependency, name)
  }
  for (const name of [...wanted, ...dev.dependsOn]) visit(name, null)
  const services = selected.map((name) => all.get(name)!)
  for (const entry of services) {
    if (entry.build) {
      throw new ContainerRefusal(
        'devcontainer_prebuild',
        `The docker-compose service "${entry.name}" builds its image. ${prebuild} Or leave it out with "runServices" in the devcontainer.json.`,
      )
    }
    if (!entry.image) throw new ContainerRefusal('devcontainer_failed', `The docker-compose service "${entry.name}" names no "image".`)
  }
  return { dev, services }
}

/**
 * Les services de fichiers docker-compose, fusionnés dans l'ordre comme le fait compose :
 * une valeur simple remplace la précédente, l'environnement et les alias s'ajoutent, un
 * volume remplace celui qui a la même cible. `environment` passe au-dessus de
 * `env_file` une fois tout fusionné, même quand un fichier suivant n'ajoute qu'un
 * `env_file`.
 */
export function parseCompose(files: { path: string; content: string }[], env: Record<string, string>, directory: string): Map<string, ComposeService> {
  const services = new Map<string, ComposeService>()
  for (const file of files) {
    let document: unknown
    try {
      document = interpolateTree(parse(file.content), env)
    } catch (err) {
      throw new ContainerRefusal('devcontainer_failed', `The docker-compose file ${file.path} cannot be read: ${(err as Error).message}`)
    }
    const declared = (document as { services?: unknown } | null)?.services
    if (!isRecord(declared)) continue
    for (const [name, raw] of Object.entries(declared)) {
      if (!isRecord(raw)) continue
      if (raw.extends !== undefined) {
        throw new ContainerRefusal('devcontainer_failed', `The docker-compose service "${name}" uses "extends", which Solera does not read in the cluster: write the service out in full.`)
      }
      const next = serviceOf(name, raw, directory, file.path)
      const known = services.get(name)
      services.set(name, known ? mergeService(known, next, raw) : next)
    }
  }
  for (const service of services.values()) {
    service.environment = { ...service.envFile, ...service.environment }
    service.envFile = {}
  }
  return services
}

function serviceOf(name: string, raw: Record<string, unknown>, directory: string, file: string): ComposeService {
  return {
    name,
    image: typeof raw.image === 'string' && raw.image.trim() ? raw.image.trim() : null,
    build: raw.build !== undefined && raw.build !== null,
    entrypoint: commandOf(raw.entrypoint),
    command: commandOf(raw.command),
    environment: environmentOf(raw.environment),
    envFile: envFilesOf(raw.env_file, directory, name),
    oneShot: raw.restart === 'no' || raw.restart === false || (typeof raw.restart === 'string' && raw.restart.startsWith('on-failure')),
    workingDir: typeof raw.working_dir === 'string' ? raw.working_dir : null,
    user: typeof raw.user === 'string' || typeof raw.user === 'number' ? String(raw.user) : null,
    volumes: [...volumesOf(raw.volumes, directory, file), ...tmpfsOf(raw.tmpfs)],
    ports: [...new Set([...portsOf(raw.ports), ...portsOf(raw.expose)])],
    aliases: aliasesOf(raw),
    memoryBytes: bytesOf(raw.mem_limit) ?? bytesOf((raw.deploy as { resources?: { limits?: { memory?: unknown } } } | undefined)?.resources?.limits?.memory),
    dependsOn: Array.isArray(raw.depends_on)
      ? raw.depends_on.filter((entry): entry is string => typeof entry === 'string')
      : isRecord(raw.depends_on)
        ? Object.keys(raw.depends_on)
        : [],
    profiles: Array.isArray(raw.profiles) ? raw.profiles.filter((entry): entry is string => typeof entry === 'string') : [],
  }
}

/** Un fichier qui surcharge un service : ce qu'il dit remplace, l'environnement et les volumes se fusionnent. */
function mergeService(base: ComposeService, next: ComposeService, raw: Record<string, unknown>): ComposeService {
  const volumes = [...base.volumes.filter((volume) => !next.volumes.some((other) => other.target === volume.target)), ...next.volumes]
  return {
    name: base.name,
    image: 'image' in raw ? next.image : base.image,
    build: 'build' in raw ? next.build : base.build,
    entrypoint: 'entrypoint' in raw ? next.entrypoint : base.entrypoint,
    command: 'command' in raw ? next.command : base.command,
    environment: { ...base.environment, ...next.environment },
    envFile: { ...base.envFile, ...next.envFile },
    oneShot: 'restart' in raw ? next.oneShot : base.oneShot,
    workingDir: 'working_dir' in raw ? next.workingDir : base.workingDir,
    user: 'user' in raw ? next.user : base.user,
    volumes,
    ports: [...new Set([...base.ports, ...next.ports])],
    aliases: [...new Set([...base.aliases, ...next.aliases])],
    memoryBytes: next.memoryBytes ?? base.memoryBytes,
    dependsOn: [...new Set([...base.dependsOn, ...next.dependsOn])],
    profiles: 'profiles' in raw ? next.profiles : base.profiles,
  }
}

/**
 * Remplace les `${VAR}`, `${VAR:-défaut}`, `${VAR-défaut}`, `${VAR:?message}` et `$VAR`
 * d'une valeur ; `$$` est un `$`. Une variable inconnue vaut une chaîne vide, comme
 * pour compose, qui ne fait que l'avertir.
 */
export function interpolate(value: string, env: Record<string, string>): string {
  return value.replace(/\$(?:\$|\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])((?:[^{}]|\{[^{}]*\})*))?\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, braced, operator, operand, bare) => {
    if (match === '$$') return '$'
    const name = (braced ?? bare) as string
    const set = Object.hasOwn(env, name)
    const current = set ? env[name]! : ''
    const filled = operator?.startsWith(':') ? current !== '' : set
    switch (operator) {
      case ':-':
      case '-':
        return filled ? current : interpolate(operand ?? '', env)
      case ':+':
      case '+':
        return filled ? interpolate(operand ?? '', env) : ''
      case ':?':
      case '?':
        if (!filled) throw new Error(`variable ${name} is required${operand ? `: ${operand}` : ''}`)
        return current
      default:
        return current
    }
  })
}

function interpolateTree(value: unknown, env: Record<string, string>): unknown {
  if (typeof value === 'string') return interpolate(value, env)
  if (Array.isArray(value)) return value.map((entry) => interpolateTree(entry, env))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, interpolateTree(entry, env)]))
  return value
}

/** Un fichier `.env` : `CLÉ=valeur`, guillemets, `export` et commentaires compris. */
export function dotenvOf(content: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[2]!.trim()
    const quote = value[0]
    if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) {
      value = value.slice(1, value.lastIndexOf(quote))
      if (quote === '"') value = value.replace(/\\n/g, '\n').replace(/\\(["\\])/g, '$1')
    } else {
      value = value.replace(/\s+#.*$/, '')
    }
    env[match[1]!] = value
  }
  return env
}

function readOptional(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** `environment`, en liste (`CLÉ=valeur`) ou en table. Une clé sans valeur viendrait de l'hôte : elle est laissée de côté. */
function environmentOf(value: unknown): Record<string, string> {
  const env: Record<string, string> = {}
  if (Array.isArray(value)) {
    for (const entry of value) {
      const match = typeof entry === 'string' ? /^([^=]+)=(.*)$/s.exec(entry) : null
      if (match) env[match[1]!] = match[2]!
    }
  } else if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null || entry === undefined) continue
      env[key] = typeof entry === 'string' ? entry : String(entry)
    }
  }
  return env
}

/** `env_file` : un chemin, une liste, ou des `{ path, required }`, relatifs au projet compose. */
function envFilesOf(value: unknown, directory: string, service: string): Record<string, string> {
  const entries = value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]
  const env: Record<string, string> = {}
  for (const entry of entries) {
    const path = typeof entry === 'string' ? entry : isRecord(entry) && typeof entry.path === 'string' ? entry.path : null
    if (!path) continue
    const required = !(isRecord(entry) && entry.required === false)
    const absolute = isAbsolute(path) ? path : resolve(directory, path)
    const content = readOptional(absolute)
    if (content === null) {
      if (required) throw new ContainerRefusal('devcontainer_failed', `The env_file ${absolute} of the docker-compose service "${service}" does not exist.`)
      continue
    }
    Object.assign(env, dotenvOf(content))
  }
  return env
}

/** Une commande compose : une liste telle quelle, ou une chaîne découpée comme le ferait un shell, sans en lancer un. */
function commandOf(value: unknown): string[] | null {
  if (Array.isArray(value)) return value.map((entry) => String(entry))
  if (typeof value === 'string') return shellWords(value)
  return null
}

/** Découpe une ligne en mots, guillemets et barres obliques inverses compris. */
export function shellWords(line: string): string[] {
  const words: string[] = []
  let word: string | null = null
  let quote: '"' | "'" | null = null
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!
    if (quote) {
      if (char === quote) quote = null
      else if (char === '\\' && quote === '"' && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!)) word += line[++i]!
      else word += char
    } else if (char === '"' || char === "'") {
      quote = char
      word ??= ''
    } else if (char === '\\' && i + 1 < line.length) {
      word = (word ?? '') + line[++i]!
    } else if (/\s/.test(char)) {
      if (word !== null) words.push(word)
      word = null
    } else {
      word = (word ?? '') + char
    }
  }
  if (word !== null) words.push(word)
  return words
}

/**
 * `volumes` d'un service, en syntaxe courte (`source:cible:ro`) ou longue. Une source
 * qui commence par `.`, `~` ou `/` est un dossier de l'hôte, résolu contre le projet
 * compose ; une autre est un volume nommé.
 */
function volumesOf(value: unknown, directory: string, file: string): ComposeVolume[] {
  if (!Array.isArray(value)) return []
  const volumes: ComposeVolume[] = []
  const bindSource = (source: string) => (isAbsolute(source) ? source : source.startsWith('~') ? source : resolve(directory, source))
  for (const entry of value) {
    if (typeof entry === 'string') {
      const parts = entry.split(':')
      if (parts.length === 1) {
        volumes.push({ type: 'volume', source: null, target: parts[0]!, readOnly: false })
        continue
      }
      const [source, target, mode = ''] = parts as [string, string, string?]
      const readOnly = mode.split(',').includes('ro')
      const bind = /^[./~]/.test(source)
      volumes.push({ type: bind ? 'bind' : 'volume', source: bind ? bindSource(source) : source, target, readOnly })
    } else if (isRecord(entry) && typeof entry.target === 'string') {
      const type = entry.type === 'bind' || entry.type === 'tmpfs' ? entry.type : 'volume'
      const source = typeof entry.source === 'string' && entry.source ? entry.source : null
      volumes.push({
        type,
        source: type === 'bind' && source ? bindSource(source) : type === 'tmpfs' ? null : source,
        target: entry.target,
        readOnly: entry.read_only === true,
      })
    } else {
      throw new ContainerRefusal('devcontainer_failed', `A volume of ${file} cannot be read: ${JSON.stringify(entry)}`)
    }
  }
  return volumes
}

function tmpfsOf(value: unknown): ComposeVolume[] {
  const entries = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
  return entries
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => ({ type: 'tmpfs' as const, source: null, target: entry.split(':')[0]!, readOnly: false }))
}

/** Les ports du conteneur dans `ports` (`"5433:5432"`, `"127.0.0.1:80:8080/tcp"`, forme longue) ou `expose`. */
function portsOf(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const ports: number[] = []
  for (const entry of value) {
    let target: unknown = entry
    if (isRecord(entry)) target = entry.target
    else if (typeof entry === 'string') target = entry.split('/')[0]!.split(':').pop()
    const range = typeof target === 'string' ? /^(\d+)(?:-(\d+))?$/.exec(target.trim()) : null
    if (typeof target === 'number') ports.push(target)
    else if (range) for (let port = Number(range[1]); port <= Number(range[2] ?? range[1]); port++) ports.push(port)
  }
  return ports.filter((port) => Number.isInteger(port) && port > 0 && port < 65536)
}

function aliasesOf(raw: Record<string, unknown>): string[] {
  const aliases = [raw.container_name, raw.hostname].filter((entry): entry is string => typeof entry === 'string')
  if (isRecord(raw.networks)) {
    for (const network of Object.values(raw.networks)) {
      if (isRecord(network) && Array.isArray(network.aliases)) aliases.push(...network.aliases.filter((entry): entry is string => typeof entry === 'string'))
    }
  }
  return [...new Set(aliases)]
}

/** Une taille compose (`512m`, `1g`, `1.5gb`, des octets) en octets ; null si elle ne se lit pas. */
export function bytesOf(value: unknown): number | null {
  if (typeof value === 'number') return value > 0 ? Math.floor(value) : null
  if (typeof value !== 'string') return null
  const match = /^\s*(\d+(?:\.\d+)?)\s*([kmgt]?)i?b?\s*$/i.exec(value)
  if (!match) return null
  const unit = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4 }[match[2]!.toLowerCase() as '' | 'k' | 'm' | 'g' | 't']
  const bytes = Math.floor(Number(match[1]) * unit)
  return bytes > 0 ? bytes : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

