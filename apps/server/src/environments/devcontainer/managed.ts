import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/**
 * Le `devcontainer.json` que Solera garde pour un projet qui n'en a pas (ADR 0001, #143).
 *
 * Hors du dépôt, dans les données de Solera : rien n'est écrit dans le projet. Il passe
 * au CLI `devcontainer` par `--config`, et le reste (démarrage, montages, CLI des agents,
 * Services) est celui du dev container d'un dépôt : il n'y a qu'un mécanisme.
 *
 * Le `devcontainer.json` du dépôt prévaut toujours : celui-ci n'est lu qu'en son absence.
 */
export class ManagedDevcontainers {
  constructor(private readonly root: string) {}

  /** Où il vit : un dossier par projet, pour que ses chemins relatifs n'en croisent pas d'autre. */
  pathOf(projectId: string): string {
    return join(this.root, projectId, 'devcontainer.json')
  }

  /** Son chemin s'il existe, null sinon. */
  configOf(projectId: string): string | null {
    const path = this.pathOf(projectId)
    return existsSync(path) ? path : null
  }

  read(projectId: string): string | null {
    const path = this.configOf(projectId)
    return path ? readFileSync(path, 'utf8') : null
  }

  /** Écrit le texte tel quel, commentaires compris, après avoir vérifié qu'il se lit. */
  async write(projectId: string, content: string): Promise<void> {
    assertDevcontainerJson(content)
    const path = this.pathOf(projectId)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content.endsWith('\n') ? content : `${content}\n`)
  }

  async remove(projectId: string): Promise<void> {
    await rm(dirname(this.pathOf(projectId)), { recursive: true, force: true })
  }
}

/** Le texte n'est pas un `devcontainer.json` qu'on saurait passer au CLI. */
export class InvalidDevcontainerError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidDevcontainerError'
  }
}

/**
 * Vérifie qu'un texte est un objet JSON, avec les commentaires et les virgules finales
 * que le format permet (JSONC). Le reste, le CLI le dira au démarrage.
 */
export function assertDevcontainerJson(content: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(stripJsonc(content))
  } catch (err) {
    throw new InvalidDevcontainerError(`This is not valid JSON: ${(err as Error).message}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidDevcontainerError('A devcontainer.json is a JSON object.')
  }
  const config = parsed as Record<string, unknown>
  if (!('image' in config) && !('build' in config) && !('dockerComposeFile' in config)) {
    throw new InvalidDevcontainerError('A devcontainer.json needs an "image", a "build" or a "dockerComposeFile".')
  }
}

/** Le `devcontainer.json` passe-t-il par docker-compose ? Faux s'il manque ou ne se lit pas. */
export function usesCompose(content: string | null): boolean {
  if (content === null) return false
  try {
    const parsed = JSON.parse(stripJsonc(content)) as { dockerComposeFile?: unknown } | null
    return parsed?.dockerComposeFile !== undefined
  } catch {
    return false
  }
}

/** Retire les commentaires et les virgules finales d'un JSONC, sans toucher aux chaînes. */
export function stripJsonc(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    const char = text[i]!
    if (char === '"') {
      const start = i
      i++
      while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
      out += text.slice(start, ++i)
    } else if (char === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
    } else if (char === ',' && /^\s*(?:\/\/[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*[}\]]/.test(text.slice(i + 1))) {
      i++
    } else {
      out += char
      i++
    }
  }
  return out
}

/** Une pile reconnue à un fichier à la racine du projet. */
export interface Stack {
  name: string
  files: string[]
  /** L'image toute faite des dev containers qui en a les outils. */
  image: string
  /** La feature officielle qui les ajoute à une autre image. */
  feature: string
}

const STACKS: Stack[] = [
  { name: 'Node.js', files: ['package.json'], image: 'mcr.microsoft.com/devcontainers/javascript-node:22', feature: 'ghcr.io/devcontainers/features/node:1' },
  { name: 'Python', files: ['pyproject.toml', 'requirements.txt', 'setup.py', 'Pipfile'], image: 'mcr.microsoft.com/devcontainers/python:3', feature: 'ghcr.io/devcontainers/features/python:1' },
  { name: 'Go', files: ['go.mod'], image: 'mcr.microsoft.com/devcontainers/go:1', feature: 'ghcr.io/devcontainers/features/go:1' },
  { name: 'Rust', files: ['Cargo.toml'], image: 'mcr.microsoft.com/devcontainers/rust:1', feature: 'ghcr.io/devcontainers/features/rust:1' },
  { name: 'Ruby', files: ['Gemfile'], image: 'mcr.microsoft.com/devcontainers/ruby:3', feature: 'ghcr.io/devcontainers/features/ruby:1' },
  { name: 'Java', files: ['pom.xml', 'build.gradle', 'build.gradle.kts'], image: 'mcr.microsoft.com/devcontainers/java:21', feature: 'ghcr.io/devcontainers/features/java:1' },
  { name: 'PHP', files: ['composer.json'], image: 'mcr.microsoft.com/devcontainers/php:8', feature: 'ghcr.io/devcontainers/features/php:1' },
  { name: '.NET', files: ['global.json'], image: 'mcr.microsoft.com/devcontainers/dotnet:8.0', feature: 'ghcr.io/devcontainers/features/dotnet:2' },
]

/** L'image de base, avec git et un utilisateur non root, quand aucune pile n'est reconnue. */
const BASE_IMAGE = 'mcr.microsoft.com/devcontainers/base:ubuntu'

/** Les piles du projet, de ce qu'on reconnaît sans lire les fichiers. */
export function detectStacks(workspace: string): Stack[] {
  return STACKS.filter((stack) => stack.files.some((file) => existsSync(join(workspace, file))))
}

/**
 * Le modèle par défaut : l'image toute faite de la première pile reconnue, et les
 * features des autres. Dans un cluster (`pullsOnly`), un pod ne construit pas d'image
 * (ADR 0002) : les features n'y sont que proposées en commentaire, pour que le modèle
 * démarre tel quel. Un point de départ à éditer.
 */
export function defaultDevcontainerJson(name: string, workspace: string, pullsOnly = false): string {
  const [first, ...others] = detectStacks(workspace)
  const features = `"features": { ${others.map((stack) => `${JSON.stringify(stack.feature)}: {}`).join(', ')} },`
  const lines = [
    '// Kept by Solera outside the repository. The repository\'s own .devcontainer, if one appears, takes precedence.',
    '// Reference: https://containers.dev/implementors/json_reference/',
    '{',
    `  "name": ${JSON.stringify(name)},`,
  ]
  if (others.length > 0 && pullsOnly) {
    lines.push(
      `  // ${others.map((stack) => stack.name).join(', ')} also found. Kubernetes pods only pull ready-made images:`,
      '  // features, which build one, are refused there.',
      `  // ${features}`,
    )
  } else if (others.length > 0) {
    lines.push(`  ${features}`)
  }
  lines.push(`  "image": ${JSON.stringify(first?.image ?? BASE_IMAGE)}`, '}')
  return `${lines.join('\n')}\n`
}
