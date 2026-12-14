import { isolationProfileSchema, toolchainSchema, type EngineGuarantees } from '@solera/protocol'
import { ALL_ENGINE_MODULES, ENGINES, satisfies, type Engine, type PlatformFacts } from './engines.js'
import { resolve } from './resolver.js'

/**
 * Les tableaux de `docs/modele-de-menace.md` (#421), écrits depuis le manifeste des
 * moteurs et le résolveur : la page ne promet que ce que le code garantit. Un test
 * échoue quand ils divergent ; `pnpm --filter @solera/server docs:threat-model` les
 * réécrit.
 */

/** Ce qui encadre un tableau généré dans la page, pour le retrouver et le remplacer. */
export function markers(name: string): { start: string; end: string } {
  return {
    start: `<!-- généré: ${name} (pnpm --filter @solera/server docs:threat-model) -->`,
    end: `<!-- fin: ${name} -->`,
  }
}

const GUARANTEE_LABELS: { [K in keyof EngineGuarantees]: { title: string; values: Record<EngineGuarantees[K], string> } } = {
  files: { title: 'Écrit dans', values: { host: "tout ce que l'utilisateur peut écrire", project: 'le dossier du projet', worktree: 'son seul worktree' } },
  credentials: { title: 'Identifiants', values: { user: "ceux de l'utilisateur", agent: 'le seul compte du CLI' } },
  network: { title: 'Réseau', values: { open: 'ouvert', proxied: 'par proxy filtrant' } },
  processes: { title: 'Processus', values: { detached: 'peuvent survivre à la session', project: 'vivent avec le conteneur du projet', session: 'meurent avec la session' } },
  host: { title: "Vue sur l'hôte", values: { full: 'entière', filtered: 'filtrée', none: 'aucune' } },
}

const GUARANTEE_KEYS = Object.keys(GUARANTEE_LABELS) as (keyof EngineGuarantees)[]

/** Les plateformes des colonnes : le confinement natif démarre, le projet a un dev container. */
const PLATFORMS: { label: string; facts: PlatformFacts }[] = [
  { label: 'Linux', facts: { os: 'linux', cluster: false, devcontainer: true, nativeConfinement: () => null } },
  { label: 'WSL', facts: { os: 'wsl', cluster: false, devcontainer: true, nativeConfinement: () => null } },
  { label: 'macOS', facts: { os: 'macos', cluster: false, devcontainer: true, nativeConfinement: () => null } },
  { label: 'Windows natif', facts: { os: 'windows', cluster: false, devcontainer: true, nativeConfinement: () => null } },
  { label: 'Kubernetes', facts: { os: 'linux', cluster: true, devcontainer: true, nativeConfinement: () => null } },
]

function row(cells: string[]): string {
  return `| ${cells.join(' | ')} |`
}

function table(header: string[], rows: string[][]): string {
  return [row(header), row(header.map(() => '---')), ...rows.map(row)].join('\n')
}

/** Une ligne par moteur : où il tourne, ce qu'il garantit, les profils qu'il tient. */
export function engineGuaranteesTable(engines: readonly Engine[] = ENGINES): string {
  const profiles = isolationProfileSchema.options
  const header = ['Moteur', 'Chaîne d\'outils', 'Tourne sur', ...GUARANTEE_KEYS.map((key) => GUARANTEE_LABELS[key].title), ...profiles.map((profile) => `\`${profile}\``)]
  const rows = engines.map((engine) => [
    `\`${engine.id}\` v${engine.version}`,
    `\`${engine.toolchain}\``,
    PLATFORMS.filter((platform) => engine.runsOn(platform.facts)).map((platform) => platform.label).join(', ') || '—',
    ...GUARANTEE_KEYS.map((key) => (GUARANTEE_LABELS[key].values as Record<string, string>)[engine.guarantees[key]]!),
    ...profiles.map((profile) => (satisfies(engine.guarantees, profile) ? 'oui' : '—')),
  ])
  return table(header, rows)
}

/** Une ligne par environnement demandé, une colonne par plateforme : le moteur retenu, ou le code du refus. */
export function resolutionTable(engines: readonly Engine[] = ENGINES): string {
  const header = ['Environnement', ...PLATFORMS.map((platform) => platform.label)]
  const rows: string[][] = []
  for (const profile of isolationProfileSchema.options) {
    for (const toolchain of toolchainSchema.options) {
      const cells = PLATFORMS.map((platform) => {
        const resolution = resolve({ toolchain, profile, agent: 'claude', modules: ALL_ENGINE_MODULES }, platform.facts, engines)
        return 'engine' in resolution ? `\`${resolution.engine.id}\`` : `refus \`${resolution.refusal.code}\``
      })
      rows.push([`\`${toolchain}.${profile}\``, ...cells])
    }
  }
  return table(header, rows)
}

export const GENERATED_TABLES: Record<string, () => string> = {
  garanties: engineGuaranteesTable,
  resolution: resolutionTable,
}

/** La page avec chaque tableau généré remis à jour ; une erreur si un marqueur manque. */
export function renderThreatModel(page: string): string {
  let out = page
  for (const [name, render] of Object.entries(GENERATED_TABLES)) {
    const { start, end } = markers(name)
    const from = out.indexOf(start)
    const to = out.indexOf(end)
    if (from < 0 || to < from) throw new Error(`docs/modele-de-menace.md: markers of the "${name}" table are missing`)
    out = `${out.slice(0, from + start.length)}\n\n${render()}\n\n${out.slice(to)}`
  }
  return out
}
