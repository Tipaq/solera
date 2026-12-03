import { readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod4'
import { clipped, MAX_THREAD_CHARS } from '../conversations/read-mcp-tools.js'
import { sessionPaths, type SessionPaths } from '../mcp/paths.js'
import { defineTool, projectScope, projectSession, toolText, type McpCaller, type McpToolContext, type McpToolResult } from '../mcp/tools.js'
import { errorMessage } from '../text.js'
import { DESIGN_SYSTEM_LINE, type StorybookState } from './storybooks.js'

/**
 * Les outils du design system lié, servis par le serveur (ADR 0004) : `list_components`,
 * `read_component`, `read_ds_page` et `show_prototype`, avec les noms, paramètres et
 * textes de l'ancien `.mjs`.
 *
 * Ils lisent le Storybook que le serveur tient lancé (`storybooks.ts`), par son fichier
 * d'état et ses manifestes : relus à chaque appel, le serveur de dev les recalculant
 * depuis le code présent. Les attentes (démarrage, indexation) cèdent à l'annulation.
 */

/** Un Storybook froid démarre en quelques secondes ; un gros DS, en une minute. */
const DESIGN_SYSTEM_WAIT_MS = 90_000

/** Le temps que Storybook indexe un fichier qui vient d'être écrit. */
const PROTOTYPE_INDEX_WAIT_MS = 10_000

const POLL_MS = 500

const FETCH_TIMEOUT_MS = 30_000

/** Ce que les types cités ajoutent au plus à une fiche de composant. */
const MAX_TYPES_CHARS = 4000

/** Le fichier d'état du Storybook de la session, ou vide sans design system lié. */
const stateFile = (caller: McpCaller) => (caller.kind === 'session' ? caller.grant.scope.designSystemState : '')

/** Ouverts dans un projet qui a un design system lié. */
const withDesignSystem = (caller: McpCaller) => projectSession(caller) && stateFile(caller) !== ''

type Failure = { error: string }

interface DocPage {
  id: string
  title: string
  path: string
  content?: string
}

/** Les deux manifestes de Storybook, lus sans schéma comme le faisait le `.mjs`. */
interface Manifest {
  data: { components?: Record<string, ComponentEntry>; docs?: Record<string, DocPage> }
  state: StorybookState
}

const fetchSignal = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)])

/** L'état du Storybook une fois prêt, en attendant qu'il le soit. */
async function designSystemReady(ctx: McpToolContext, paths: SessionPaths): Promise<{ state: StorybookState } | Failure> {
  const deadline = Date.now() + DESIGN_SYSTEM_WAIT_MS
  let state: StorybookState | null = null
  for (;;) {
    state = await readFile(stateFile(ctx.caller), 'utf8')
      .then((text) => JSON.parse(text) as StorybookState)
      .catch(() => null)
    if (state?.status === 'ready' || state?.status === 'failed') break
    if (Date.now() > deadline) break
    await sleep(POLL_MS, undefined, { signal: ctx.signal })
  }
  if (!state) {
    return { error: "Le Storybook du design system n'est pas lancé : Solera le démarre au début de chaque tour. Réessaie au prochain message." }
  }
  if (state.status === 'starting') {
    return { error: `Le Storybook du design system (${paths.seen(state.path)}) démarre encore. Réessaie dans un moment.` }
  }
  if (state.status === 'failed') {
    return {
      error: `Le Storybook du design system (${paths.seen(state.path)}) n'a pas pu démarrer. Son journal est ${paths.seen(state.log)}.\n\n${state.error ?? ''}`,
    }
  }
  return { state }
}

/** Un manifeste du design system, `components` ou `docs`, lu au Storybook lancé. */
async function designSystemManifest(ctx: McpToolContext, paths: SessionPaths, kind: 'components' | 'docs'): Promise<Manifest | Failure> {
  const ready = await designSystemReady(ctx, paths)
  if ('error' in ready) return ready
  const { state } = ready
  let response: Response
  try {
    response = await fetch(`${state.url}/manifests/${kind}.json`, { signal: fetchSignal(ctx.signal) })
  } catch (err) {
    return { error: `Le Storybook du design system (${state.url}) ne répond pas : ${errorMessage(err)}` }
  }
  if (response.status === 404) {
    return {
      error: `Le Storybook du design system (${paths.seen(state.path)}) ne publie pas de manifeste de ${kind === 'docs' ? 'pages' : 'composants'}. Il faut Storybook 10.3 ou plus et \`features: { componentsManifest: true }\` dans son \`.storybook/main.ts\`.`,
    }
  }
  if (!response.ok) return { error: `Le Storybook du design system a répondu ${response.status}.` }
  return { data: (await response.json()) as Manifest['data'], state }
}

interface StoryEntry {
  id: string
  type?: string
  name: string
  title: string
  exportName?: string
  importPath: string
  tags?: string[]
}

/** L'index des stories, qui porte leurs tags : c'est lui qui dit quels prototypes sont candidats. */
async function storyIndex(state: StorybookState, signal: AbortSignal): Promise<StoryEntry[]> {
  try {
    const response = await fetch(`${state.url}/index.json`, { signal: fetchSignal(signal) })
    return response.ok ? (Object.values(((await response.json()) as { entries?: object }).entries ?? {}) as StoryEntry[]) : []
  } catch {
    return []
  }
}

/**
 * Les prototypes, rangés à part du DS. Un Storybook sert tous les projets qui lient son
 * DS : ceux des autres projets ne sont pas montrés, et ceux de ce projet seulement s'ils
 * sont candidats.
 */
function prototypeScope(state: StorybookState, projectId: string) {
  const root = state.prototypes ? resolve(state.prototypes) : null
  const own = root ? join(root, projectId) : null
  const within = (path: string | undefined, directory: string) => {
    const absolute = resolve(state.path, path ?? '')
    return absolute === directory || absolute.startsWith(directory + sep)
  }
  return {
    own,
    isPrototype: (path: string | undefined) => root !== null && within(path, root),
    isOwn: (path: string | undefined) => own !== null && within(path, own),
  }
}

interface ComponentEntry {
  id: string
  name: string
  path: string
  import?: string
  description?: string
  error?: { message?: string; name?: string }
  jsDocTags?: Record<string, string | string[]>
  stories?: { name: string; description?: string; snippet?: string }[]
  reactDocgen?: Docgen
  reactDocgenTypescript?: Docgen
}

interface Docgen {
  description?: string
  definedInFile?: string
  filePath?: string
  exportName?: string
  props?: Record<string, DocgenProp>
  composes?: string[]
  error?: { message?: string } | string
}

interface DocgenProp {
  required?: boolean
  tsType?: { raw?: string; name?: string }
  type?: { raw?: string; name?: string }
  flowType?: { raw?: string; name?: string }
  defaultValue?: { value?: string } | null
  description?: string
}

/** Les composants du DS, sans les prototypes ; puis les candidats de ce projet. */
async function splitComponents(components: Manifest, projectId: string, signal: AbortSignal) {
  const scope = prototypeScope(components.state, projectId)
  const entries = Object.values(components.data.components ?? {})
  const ds = entries.filter((entry) => !scope.isPrototype(entry.path))
  const own = entries.filter((entry) => scope.isOwn(entry.path))
  if (own.length === 0) return { ds, candidates: [] as ComponentEntry[] }
  const candidateFiles = new Set(
    (await storyIndex(components.state, signal))
      .filter((story) => story.tags?.includes('candidate') && scope.isOwn(story.importPath))
      .map((story) => resolve(components.state.path, story.importPath)),
  )
  return { ds, candidates: own.filter((entry) => candidateFiles.has(resolve(components.state.path, entry.path))) }
}

const firstLine = (value: string | undefined) =>
  (value ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean) ?? ''

/** La première phrase du premier paragraphe : une description de story est coupée à la largeur du fichier. */
function firstSentence(value: string | undefined): string {
  const paragraph = (value ?? '').trim().split(/\n\s*\n/)[0]!.replace(/\s*\n\s*/g, ' ')
  const sentence = paragraph.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? paragraph
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence
}

/**
 * Le premier paragraphe de texte d'une page MDX, hors imports, balises et titres, et non
 * le `summary` du manifeste, que Storybook coupe au milieu d'un mot.
 */
function firstProse(content: string | undefined): string {
  const paragraphs = (content ?? '').split(/\n\s*\n/).map((paragraph) => paragraph.trim())
  return (
    paragraphs.find(
      (paragraph) =>
        paragraph &&
        !/^(?:import|export)\s/.test(paragraph) &&
        !paragraph.startsWith('<') &&
        !paragraph.startsWith('#') &&
        !paragraph.startsWith('```') &&
        !paragraph.startsWith('|'),
    ) ?? ''
  )
}

/**
 * Les imports qui amènent le composant, tirés de ceux de ses stories : ceux qui le
 * nomment, à défaut tous, plutôt que d'en deviner un.
 */
function componentImports(entry: ComponentEntry): string[] {
  const statements = (entry.import ?? '')
    .split(/;\s*\n|\n(?=import\s)/)
    .map((statement) => statement.replace(/\s+/g, ' ').replace(/,\s*}/, ' }').replace(/;$/, '').trim())
    .filter(Boolean)
  const names = [entry.name, entry.reactDocgen?.exportName]
    .filter((name): name is string => Boolean(name))
    .flatMap((name) => name.split(','))
    .map((name) => name.trim())
  const naming = statements.filter((statement) =>
    names.some((name) => new RegExp(`[{,\\s]${name.replace(/[^\w$]/g, '')}[\\s,}]`).test(statement)),
  )
  return naming.length > 0 ? naming : statements
}

function renderComponentList(entries: ComponentEntry[], candidates: ComponentEntry[], docs: Manifest | Failure): string {
  const usable = entries.filter((entry) => !entry.error)
  const broken = entries.filter((entry) => entry.error)
  const lines = [`Design system : ${usable.length} composant(s).`, '', '## Composants']
  for (const entry of usable) {
    const about = firstSentence(docgenOf(entry)?.description || entry.description)
    lines.push(`- \`${entry.id}\` **${entry.name}**${about ? ` — ${about}` : ''}`)
    for (const statement of componentImports(entry)) lines.push(`  \`${statement}\``)
  }
  if (broken.length > 0) {
    lines.push(
      '',
      `${broken.length} fichier(s) de stories que Storybook n'a pas su lire, donc absents : ${broken.map((entry) => `\`${entry.id}\` (${firstLine(entry.error?.message ?? entry.error?.name)})`).join(', ')}.`,
    )
  }
  if (candidates.length > 0) {
    lines.push(
      '',
      '## Candidats de ce projet',
      "Créés dans les prototypes de ce projet, faute de brique dans le DS, et pas encore acceptés dedans : à réutiliser dans les prototypes, jamais dans le code du projet.",
    )
    for (const entry of candidates) lines.push(`- \`${entry.id}\` **${entry.name}** — ${entry.path}`)
  }
  const pages = 'error' in docs ? [] : Object.values(docs.data.docs ?? {})
  if (pages.length > 0) {
    // Avec leur première phrase : un titre comme « Couleur » ne dit pas qu'on y trouve le jeton d'une erreur.
    lines.push(
      '',
      '## Pages',
      ...pages.map((page) => {
        const about = firstSentence(firstProse(page.content))
        return `- \`${page.id}\` **${page.title}**${about ? ` — ${about}` : ''}`
      }),
    )
  }
  return lines.join('\n')
}

/**
 * Ce que l'extracteur de props a tiré du composant, quelle que soit sa forme :
 * `reactDocgen` par défaut, `reactDocgenTypescript` si le DS le demande.
 */
function docgenOf(entry: ComponentEntry) {
  const docgen = entry.reactDocgen ?? entry.reactDocgenTypescript
  if (!docgen) return null
  return {
    description: docgen.description ?? '',
    file: docgen.definedInFile ?? docgen.filePath ?? null,
    props: Object.entries(docgen.props ?? {}).map(([name, prop]) => {
      const type = prop.tsType ?? prop.type ?? prop.flowType
      return {
        name,
        required: Boolean(prop.required),
        type: type?.raw ?? type?.name ?? '?',
        defaultValue: prop.defaultValue?.value ?? null,
        description: prop.description?.trim() ?? '',
      }
    }),
    composes: docgen.composes ?? [],
    error: docgen.error ? ((docgen.error as { message?: string }).message ?? String(docgen.error)) : null,
  }
}

type DocgenSummary = NonNullable<ReturnType<typeof docgenOf>>

/** Des noms que tout agent connaît : les chercher dans le DS ne rapporterait rien. */
const WELL_KNOWN_TYPES = new Set([
  'Array', 'ReadonlyArray', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit',
  'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'Promise', 'Set', 'Map',
  'Date', 'Error', 'Function', 'React', 'ReactNode', 'ReactElement', 'JSX', 'CSSProperties',
  'Ref', 'RefObject', 'ComponentProps', 'ComponentPropsWithoutRef', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'HTMLDivElement', 'Element', 'Event',
  'MouseEvent', 'KeyboardEvent', 'ChangeEvent', 'FocusEvent', 'SetStateAction', 'Dispatch',
])

/** Les noms de type qu'un texte de type cite. */
function typeNames(type: string): string[] {
  return [...type.matchAll(/\b[A-Z][A-Za-z0-9_]+\b/g)].map((match) => match[0]).filter((name) => !WELL_KNOWN_TYPES.has(name))
}

/**
 * La déclaration d'un type dans un source, avec le JSDoc qui la précède. Une lecture de
 * texte et non de TypeScript : elle rate les déclarations exotiques, et l'agent garde le
 * chemin du fichier pour le reste.
 */
function declarationOf(source: string, name: string): string | null {
  const match = new RegExp(`(^|\\n)((?:export\\s+)?(?:declare\\s+)?(interface|type)\\s+${name}\\b)`).exec(source)
  if (!match) return null
  let begin = match.index + match[1]!.length
  const before = source.slice(0, begin)
  // Le dernier commentaire seulement, et collé à la déclaration.
  const doc = /\/\*\*(?:(?!\*\/)[^])*\*\/[ \t]*\n[ \t]*$/.exec(before)
  if (doc) begin = doc.index

  // Une `interface` s'arrête à l'accolade qui ferme son corps ; un `type`, au `;`, à la
  // ligne vide ou à la déclaration suivante, hors parenthèses et accolades.
  let depth = 0
  let i = match.index + match[1]!.length + match[2]!.length
  for (; i < source.length; i++) {
    const char = source[i]
    if (char === '{' || char === '(' || char === '[') depth++
    else if (char === '}' || char === ')' || char === ']') {
      depth--
      if (match[3] === 'interface' && char === '}' && depth === 0) {
        i++
        break
      }
    } else if (
      match[3] === 'type' &&
      depth === 0 &&
      (char === ';' || source.startsWith('\n\n', i) || /^\n(?:export|import|const|function|interface|type)\b/.test(source.slice(i, i + 12)))
    ) {
      break
    }
  }
  const declaration = source.slice(begin, i).trim()
  return declaration.length > 1500 ? `${declaration.slice(0, 1500)}\n[...]` : declaration
}

/**
 * Les types que les props nomment sans les détailler, retrouvés dans le source du
 * composant puis dans les fichiers relatifs dont il les importe, sur deux niveaux.
 */
async function referencedDeclarations(docgen: DocgenSummary | null): Promise<string[]> {
  if (!docgen?.file) return []
  const sources = new Map<string, string | null>()
  const read = async (file: string) => {
    if (!sources.has(file)) sources.set(file, await readFile(file, 'utf8').catch(() => null))
    return sources.get(file)!
  }
  const locate = async (name: string, file: string) => {
    const source = await read(file)
    if (!source) return null
    const local = declarationOf(source, name)
    if (local) return { declaration: local, file }
    const from = new RegExp(`import\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s+from\\s+['"](\\.[^'"]+)['"]`).exec(source)
    if (!from) return null
    const base = resolve(dirname(file), from[1]!)
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
      const content = await read(candidate)
      const found = content && declarationOf(content, name)
      if (found) return { declaration: found, file: candidate }
    }
    return null
  }

  const seen = new Set<string>()
  const found: string[] = []
  let pending = [...new Set(docgen.props.flatMap((prop) => typeNames(prop.type)))].map((name) => [name, docgen.file!] as const)
  for (let level = 0; level < 3 && pending.length > 0; level++) {
    const next: (readonly [string, string])[] = []
    for (const [name, file] of pending) {
      if (seen.has(name)) continue
      seen.add(name)
      const hit = (await locate(name, file)) ?? (file === docgen.file ? null : await locate(name, docgen.file))
      if (!hit) continue
      found.push(hit.declaration)
      const body = hit.declaration.replace(/^[^]*?\b(?:interface|type)\s+\w+/, '')
      next.push(...typeNames(body).map((cited) => [cited, hit.file] as const))
    }
    pending = next
  }

  // Au-delà, ce n'est plus un complément de fiche mais un fichier recopié.
  const kept: string[] = []
  let total = 0
  for (const declaration of found) {
    if (total + declaration.length > MAX_TYPES_CHARS) break
    kept.push(declaration)
    total += declaration.length
  }
  return kept
}

async function renderComponent(entry: ComponentEntry): Promise<string> {
  const docgen = docgenOf(entry)
  const lines = [`# ${entry.name}`, '', `Stories : ${entry.path}`]
  if (docgen?.file) lines.push(`Source : ${docgen.file}`)
  if (entry.import) lines.push('', '```tsx', entry.import.trim(), '```')
  const about = [docgen?.description, entry.description].filter((part): part is string => Boolean(part?.trim()))
  if (about.length > 0) lines.push('', ...new Set(about.map((part) => part.trim())))
  const tags = Object.entries(entry.jsDocTags ?? {})
  if (tags.length > 0) lines.push('', ...tags.map(([tag, values]) => `@${tag} ${[values].flat().join(', ')}`))

  if (docgen && docgen.props.length > 0) {
    lines.push('', '## Props')
    for (const prop of docgen.props) {
      const defaults = prop.defaultValue !== null ? ` = ${prop.defaultValue}` : ''
      lines.push(`- \`${prop.name}${prop.required ? '' : '?'}: ${prop.type}\`${defaults}${prop.description ? ` — ${prop.description}` : ''}`)
    }
  }
  if (docgen?.composes.length) lines.push('', `Accepte aussi les props de : ${docgen.composes.join(', ')}.`)
  if (docgen?.error) lines.push('', `Props non lues : ${docgen.error}`)

  const declarations = await referencedDeclarations(docgen)
  if (declarations.length > 0) lines.push('', '## Types cités par les props', '```ts', declarations.join('\n\n'), '```')

  const stories = entry.stories ?? []
  if (stories.length > 0) {
    lines.push('', '## Stories')
    for (const story of stories) {
      lines.push('', `### ${story.name}`)
      if (story.description) lines.push(story.description.trim())
      if (story.snippet) lines.push('```tsx', story.snippet.trim(), '```')
    }
  }
  return clipped(lines.join('\n'), MAX_THREAD_CHARS)
}

export const listComponentsTool = defineTool({
  name: 'list_components',
  description:
    "Liste le design system lié à ce projet : ses composants, chacun avec la ligne d'import à recopier et une phrase sur son usage, puis ses pages de règles (principes, fondations, gabarits). Appelle cet outil avant de créer ou de styler un composant d'interface : ce que tu t'apprêtes à écrire existe peut-être déjà, ou s'assemble à partir de ce qui existe. Rend un résumé : read_component pour les props et les exemples d'un composant, read_ds_page pour une page.",
  family: 'soleraMcp',
  offered: withDesignSystem,
  schema: z.object({}),
  handler: async (_args, ctx) => {
    const paths = sessionPaths(ctx.caller)
    const [components, docs] = await Promise.all([designSystemManifest(ctx, paths, 'components'), designSystemManifest(ctx, paths, 'docs')])
    if ('error' in components) return toolText(components.error, true)
    const { ds, candidates } = await splitComponents(components, projectScope(ctx.caller).projectId, ctx.signal)
    return toolText(renderComponentList(ds, candidates, docs))
  },
})

export const readComponentTool = defineTool({
  name: 'read_component',
  description:
    "Lit la fiche d'un composant du design system lié : sa ligne d'import, ce qu'il est et quand s'en servir, ses props avec leurs types, leurs valeurs par défaut et celles qui sont exigées, et le code de chacune de ses stories, qui montrent ses variantes. Appelle cet outil avant d'utiliser un composant : les exemples disent comment il s'emploie ici, mieux qu'un composant du même nom ailleurs.",
  family: 'soleraMcp',
  offered: withDesignSystem,
  schema: z.object({
    id: z.string().describe("Identifiant rendu par list_components (`primitives-button`), ou nom du composant (`Button`)."),
  }),
  handler: async (args, ctx) => {
    const id = args.id.trim()
    if (!id) return toolText('Le paramètre `id` est requis.', true)
    const manifest = await designSystemManifest(ctx, sessionPaths(ctx.caller), 'components')
    if ('error' in manifest) return toolText(manifest.error, true)
    const { ds, candidates } = await splitComponents(manifest, projectScope(ctx.caller).projectId, ctx.signal)
    const entries = [...ds, ...candidates]
    const found = entries.find((entry) => entry.id === id) ?? entries.find((entry) => entry.name?.toLowerCase() === id.toLowerCase())
    if (!found) return toolText(`Aucun composant « ${id} » dans le design system. list_components donne les identifiants.`, true)
    return toolText(await renderComponent(found))
  },
})

export const readDsPageTool = defineTool({
  name: 'read_ds_page',
  description:
    "Lit une page de règles du design system lié, en MDX : ses principes, une fondation (couleur, espacement, typographie...) ou un gabarit d'écran. Appelle cet outil quand tu composes un écran ou que tu hésites sur une valeur : la page dit laquelle choisir et pourquoi, là où une fiche de composant ne dit que ce qu'il accepte.",
  family: 'soleraMcp',
  offered: withDesignSystem,
  schema: z.object({ id: z.string().describe('Identifiant rendu par list_components (`principes--docs`).') }),
  handler: async (args, ctx) => {
    const id = args.id.trim()
    if (!id) return toolText('Le paramètre `id` est requis.', true)
    const manifest = await designSystemManifest(ctx, sessionPaths(ctx.caller), 'docs')
    if ('error' in manifest) return toolText(manifest.error, true)
    const page = Object.values(manifest.data.docs ?? {}).find((entry) => entry.id === id)
    if (!page) return toolText(`Aucune page « ${id} » dans le design system. list_components donne les identifiants.`, true)
    return toolText(clipped(`# ${page.title}\n\nSource : ${page.path}\n\n${page.content ?? ''}`, MAX_THREAD_CHARS))
  },
})

/**
 * L'aperçu d'un prototype : la story, cherchée dans l'index de Storybook, et son adresse
 * sous le relais de Solera. C'est l'interface qui l'ouvre dans la vue Web, en lisant
 * cette adresse dans le résultat de l'outil.
 */
async function showPrototype(args: { file: string; story?: string }, ctx: McpToolContext): Promise<McpToolResult> {
  const paths = sessionPaths(ctx.caller)
  const ready = await designSystemReady(ctx, paths)
  if ('error' in ready) return toolText(ready.error, true)
  const { state } = ready
  const scope = prototypeScope(state, projectScope(ctx.caller).projectId)
  if (!scope.own || !state.base) {
    return toolText("Ce Storybook ne connaît pas de dossier de prototypes : Solera doit être redémarré pour le lui donner.", true)
  }
  if (state.hooked === false) {
    return toolText(
      `Le Storybook du design system (${paths.seen(state.path)}) ne charge pas les prototypes : son \`.storybook/main.ts\` doit finir par cette ligne, à la place de son \`export default config\` :\n\n\`\`\`ts\n${DESIGN_SYSTEM_LINE}\n\`\`\`\n\nC'est une modification du DS, pas du projet : demande-la à l'utilisateur plutôt que de la faire.`,
      true,
    )
  }
  const requested = args.file.trim()
  if (!requested) return toolText('Le paramètre `file` est requis.', true)
  // Un chemin à lettre de lecteur vu du conteneur se lit sur l'hôte ; relatif, il part du dossier de prototypes.
  const file = resolve(scope.own, requested.startsWith('/mnt/') ? paths.onHost(requested) : requested)
  if (!scope.isOwn(file)) {
    return toolText(`Un prototype de ce projet vit dans \`${paths.seen(scope.own)}\`, et \`${paths.seen(file)}\` n'y est pas.`, true)
  }
  if (!(await stat(file).catch(() => null))) return toolText(`Aucun fichier \`${paths.seen(file)}\`.`, true)

  const deadline = Date.now() + PROTOTYPE_INDEX_WAIT_MS
  let stories: StoryEntry[] = []
  for (;;) {
    stories = (await storyIndex(state, ctx.signal)).filter((entry) => entry.type === 'story' && resolve(state.path, entry.importPath) === file)
    if (stories.length > 0 || Date.now() > deadline) break
    await sleep(POLL_MS, undefined, { signal: ctx.signal })
  }
  if (stories.length === 0) {
    // Un fichier que Storybook n'a pas su lire figure au manifeste avec son erreur.
    const components = await designSystemManifest(ctx, paths, 'components')
    const broken =
      'error' in components
        ? null
        : Object.values(components.data.components ?? {}).find((entry) => entry.error && resolve(state.path, entry.path) === file)
    const reason = broken
      ? `Storybook n'a pas su le lire :\n\n${broken.error?.message ?? broken.error?.name ?? ''}`
      : "Storybook ne l'a pas indexé : son nom doit finir par `.stories.tsx` (ou `.ts`, `.jsx`, `.js`), et il doit exporter par défaut un `meta` et au moins une story."
    return toolText(`Aucune story dans \`${paths.seen(file)}\`. ${reason}\n\nLe journal du Storybook est ${paths.seen(state.log)}.`, true)
  }

  const wanted = args.story?.trim() ?? ''
  const story = (wanted && stories.find((entry) => entry.exportName === wanted || entry.name === wanted)) || stories[0]!
  if (wanted && story.exportName !== wanted && story.name !== wanted) {
    return toolText(`Aucune story « ${wanted} » dans ce fichier. Elles sont : ${stories.map((entry) => entry.exportName ?? entry.name).join(', ')}.`, true)
  }
  const url = `${state.base}iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`
  const lines = [`Aperçu de « ${story.title} › ${story.name} » ouvert dans la vue Web.`, '', `URL: ${url}`]
  if (story.tags?.includes('candidate')) {
    lines.push('', "Story taguée `candidate` : dis à l'utilisateur quel composant manque au DS et pourquoi.")
  }
  const others = stories.filter((entry) => entry !== story)
  if (others.length > 0) lines.push('', `Autres stories du fichier : ${others.map((entry) => entry.exportName ?? entry.name).join(', ')}.`)
  lines.push('', "Tu ne vois pas le rendu : une erreur d'exécution s'affiche dans l'aperçu, pas ici. Demande à l'utilisateur ce qu'il voit si un doute subsiste.")
  return toolText(lines.join('\n'))
}

export const showPrototypeTool = defineTool({
  name: 'show_prototype',
  description:
    "Affiche un prototype dans la vue Web de l'utilisateur : une story que tu as écrite dans le dossier de prototypes de ce projet, compilée par le Storybook du design system lié. Appelle cet outil après avoir écrit ou modifié le fichier : l'aperçu s'ouvre à côté du fil, puis suit tes modifications de lui-même. Rend l'adresse de l'aperçu et les autres stories du fichier, ou l'erreur de Storybook si le fichier ne se lit pas.",
  family: 'soleraMcp',
  offered: withDesignSystem,
  schema: z.object({
    file: z.string().describe('Chemin du fichier de stories, absolu ou relatif au dossier de prototypes du projet (`Profil.stories.tsx`).'),
    story: z.string().describe("Nom de la story à afficher, tel qu'exporté (`Défaut`). La première du fichier si omis.").optional(),
  }),
  handler: showPrototype,
})

export const DESIGN_SYSTEM_TOOLS = [listComponentsTool, readComponentTool, readDsPageTool, showPrototypeTool]
