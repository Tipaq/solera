import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openForeignDatabase, type SqliteHandle } from '@solera/db'
import { transcriptFolderName } from '../agents/claude/transcript.js'
import type { Paths } from '../config.js'

/**
 * Repointage : réécrire les chemins absolus d'une instance déplacée sur une autre machine.
 *
 * Solera, et les CLI qu'il pilote, retiennent des chemins absolus : le dossier d'un
 * projet, celui d'un worktree, d'une pièce jointe, mais aussi le cwd dont Claude tire le
 * nom du dossier de ses transcripts. Quand le home change (`/home/a` devenu `/home/b`),
 * tout cela pointe dans le vide et les sessions ne se reprennent plus. Ce module
 * remplace un préfixe par un autre partout où il apparaît, en une seule passe.
 *
 * Le remplacement est générique (toutes les colonnes texte, tout le texte des fichiers
 * visés) plutôt qu'une liste de colonnes : un chemin oublié dans un payload JSON ne
 * casse rien sur le coup et se découvre des semaines plus tard. `checkRelocation` dit
 * ensuite ce qui reste de l'ancien préfixe et ce qui manque sur le disque.
 */

export interface PathMapping {
  from: string
  to: string
}

/** Ce qu'une passe a changé, ou changerait à blanc. */
export interface RewriteReport {
  /** `table.colonne` ou chemin de fichier, et le nombre de valeurs réécrites. */
  changes: { kind: 'colonne' | 'fichier' | 'dossier' | 'git'; target: string; count: number }[]
  /** Valeurs laissées telles quelles parce que la réécriture heurtait une contrainte. */
  conflicts: string[]
}

export function emptyReport(): RewriteReport {
  return { changes: [], conflicts: [] }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Normalise les correspondances : sans barre finale, la plus longue d'abord. */
export function normalizeMappings(mappings: PathMapping[]): PathMapping[] {
  const trim = (p: string) => (p.length > 1 ? p.replace(/\/+$/, '') : p)
  const out = mappings.map((m) => ({ from: trim(m.from), to: trim(m.to) }))
  for (const m of out) {
    if (!m.from.startsWith('/') || !m.to.startsWith('/')) {
      throw new Error(`Chemins absolus attendus : ${m.from} → ${m.to}`)
    }
    if (m.from === '/') throw new Error('Repointer la racine entière réécrirait tout chemin')
  }
  return out.sort((a, b) => b.from.length - a.from.length)
}

/**
 * Remplace les préfixes dans un texte, en une passe : la sortie d'une correspondance
 * n'est jamais relue par une autre.
 *
 * Un préfixe ne compte que s'il s'arrête sur une frontière de chemin : `/home/tim` ne
 * touche pas `/home/timothee`. Les noms de dossier de transcripts Claude
 * (`.claude/projects/-home-tim-…`) suivent la même table, sous leur forme en tirets.
 */
export function createRewriter(mappings: PathMapping[]): (text: string) => string {
  const normalized = normalizeMappings(mappings)
  if (normalized.length === 0) return (text) => text
  const byPath = new Map(normalized.map((m) => [m.from, m.to]))
  const pathPattern = new RegExp(
    `(${normalized.map((m) => escapeRegExp(m.from)).join('|')})(?![A-Za-z0-9._-])`,
    'g',
  )
  const bySlug = new Map(normalized.map((m) => [transcriptFolderName(m.from), transcriptFolderName(m.to)]))
  // Le slug n'a plus de séparateur : un tiret peut être un `/` comme un `-` d'origine.
  // On ne le réécrit donc que derrière `projects/`, là où Claude le pose.
  const slugPattern = new RegExp(
    `(projects[/\\\\]+)(${[...bySlug.keys()].map(escapeRegExp).join('|')})(?=[-/\\\\"'\\s]|$)`,
    'g',
  )
  return (text) => {
    if (!text) return text
    return text
      .replace(pathPattern, (match) => byPath.get(match) ?? match)
      .replace(slugPattern, (_m, lead: string, slug: string) => lead + (bySlug.get(slug) ?? slug))
  }
}

/** Les motifs `LIKE` qui repèrent une valeur à réécrire, chemins et slugs confondus. */
function likeNeedles(mappings: PathMapping[]): string[] {
  const needles = new Set<string>()
  for (const m of normalizeMappings(mappings)) {
    needles.add(m.from)
    needles.add(transcriptFolderName(m.from))
  }
  return [...needles]
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * Les tables à parcourir. Les tables internes de SQLite et les tables d'ombre des index
 * plein texte sont laissées de côté : FTS5 les tient à jour lui-même quand on écrit dans
 * la table virtuelle.
 */
function rewritableTables(sqlite: SqliteHandle): string[] {
  const rows = sqlite.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table'`).all() as {
    name: string
    sql: string | null
  }[]
  const virtual = rows.filter((r) => /CREATE VIRTUAL TABLE/i.test(r.sql ?? '')).map((r) => r.name)
  return rows
    .map((r) => r.name)
    .filter((name) => !name.startsWith('sqlite_'))
    .filter((name) => !virtual.some((v) => name.startsWith(`${v}_`)))
}

function textColumns(sqlite: SqliteHandle, table: string): string[] {
  const cols = sqlite.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as { name: string; type: string }[]
  // Un type vide (tables virtuelles, colonnes sans affinité) peut tenir du texte.
  return cols.filter((c) => c.type === '' || /TEXT|CHAR|CLOB|JSON/i.test(c.type)).map((c) => c.name)
}

function hasRowid(sqlite: SqliteHandle, table: string): boolean {
  try {
    sqlite.prepare(`SELECT rowid FROM ${quoteIdent(table)} LIMIT 0`).all()
    return true
  } catch {
    return false
  }
}

/**
 * Réécrit les préfixes dans toutes les colonnes texte d'une base SQLite, en une
 * transaction. Sert à la base de Solera comme à celles des CLI (opencode, codex).
 *
 * Une valeur dont la réécriture heurte une contrainte (deux chemins devenus le même dans
 * une clé primaire) reste telle quelle et figure dans `conflicts`.
 */
export function rewriteDatabase(
  sqlite: SqliteHandle,
  mappings: PathMapping[],
  options: { dryRun?: boolean; label?: string } = {},
): RewriteReport {
  const rewrite = createRewriter(mappings)
  const needles = likeNeedles(mappings)
  const report = emptyReport()
  const label = options.label ? `${options.label}:` : ''

  const run = () => {
    for (const table of rewritableTables(sqlite)) {
      if (!hasRowid(sqlite, table)) continue
      for (const column of textColumns(sqlite, table)) {
        const where = needles.map(() => `instr(CAST(${quoteIdent(column)} AS TEXT), ?) > 0`).join(' OR ')
        const rows = sqlite
          .prepare(`SELECT rowid AS id, ${quoteIdent(column)} AS value FROM ${quoteIdent(table)} WHERE ${where}`)
          .all(...needles) as { id: number; value: unknown }[]
        const update = sqlite.prepare(`UPDATE ${quoteIdent(table)} SET ${quoteIdent(column)} = ? WHERE rowid = ?`)
        let count = 0
        for (const row of rows) {
          if (typeof row.value !== 'string') continue
          const next = rewrite(row.value)
          if (next === row.value) continue
          if (!options.dryRun) {
            try {
              update.run(next, row.id)
            } catch (err) {
              if (!/constraint/i.test(String((err as Error).message))) throw err
              report.conflicts.push(`${label}${table}.${column} rowid ${row.id} : ${(err as Error).message}`)
              continue
            }
          }
          count++
        }
        if (count > 0) report.changes.push({ kind: 'colonne', target: `${label}${table}.${column}`, count })
      }
    }
  }
  if (options.dryRun) run()
  else sqlite.transaction(run)()
  return report
}

/** Faux pour un fichier qui ressemble à du binaire : on n'y touche pas. */
function looksLikeText(buffer: Buffer): boolean {
  return !buffer.subarray(0, 8192).includes(0)
}

/** Réécrit un fichier texte. Vrai s'il a changé (ou changerait, à blanc). */
export function rewriteFile(path: string, mappings: PathMapping[], options: { dryRun?: boolean } = {}): boolean {
  const buffer = readFileSync(path)
  if (!looksLikeText(buffer)) return false
  const before = buffer.toString('utf8')
  const after = createRewriter(mappings)(before)
  if (after === before) return false
  if (!options.dryRun) writeFileSync(path, after)
  return true
}

/**
 * Réécrit les fichiers d'une arborescence qui passent le filtre. Les liens symboliques ne
 * sont pas suivis, et un dossier absent ne compte pour rien.
 */
export function rewriteTree(
  root: string,
  mappings: PathMapping[],
  options: { dryRun?: boolean; include?: (path: string) => boolean } = {},
): RewriteReport {
  const report = emptyReport()
  if (!existsSync(root)) return report
  const include = options.include ?? (() => true)
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && include(path) && rewriteFile(path, mappings, options)) {
        report.changes.push({ kind: 'fichier', target: path, count: 1 })
      }
    }
  }
  if (statSync(root).isDirectory()) walk(root)
  else if (include(root) && rewriteFile(root, mappings, options)) report.changes.push({ kind: 'fichier', target: root, count: 1 })
  return report
}

/**
 * Le nouveau nom d'un dossier de transcripts Claude, ou `undefined` s'il ne bouge pas.
 *
 * Le nom seul est ambigu : un tiret y remplace aussi bien un `/` qu'un `-`, si bien que
 * `-home-tim` est le début de `-home-tim-north-…`. Le cwd que Claude écrit dans ses
 * transcripts lève l'ambiguïté ; on ne retombe sur le préfixe du nom que lorsqu'aucun
 * transcript lisible ne le donne.
 */
function claudeDirRelocator(mappings: PathMapping[]): (projectsDir: string, name: string) => string | undefined {
  const rewrite = createRewriter(mappings)
  const slugs = normalizeMappings(mappings).map((m) => ({ from: transcriptFolderName(m.from), to: transcriptFolderName(m.to) }))
  return (projectsDir, name) => {
    const cwd = transcriptCwd(join(projectsDir, name))
    const target =
      cwd !== undefined && transcriptFolderName(cwd) === name
        ? transcriptFolderName(rewrite(cwd))
        : slugs
            .filter((s) => name === s.from || name.startsWith(`${s.from}-`))
            .map((s) => s.to + name.slice(s.from.length))[0]
    return target === name ? undefined : target
  }
}

/** Le cwd d'un dossier de transcripts, lu au début du premier transcript qui le porte. */
function transcriptCwd(dir: string): string | undefined {
  if (!statSync(dir).isDirectory()) return undefined
  const head = Buffer.alloc(64 * 1024)
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.jsonl')) continue
    const fd = openSync(join(dir, file), 'r')
    let read: number
    try {
      read = readSync(fd, head, 0, head.length, 0)
    } finally {
      closeSync(fd)
    }
    const match = /"cwd":("(?:[^"\\]|\\.)*")/.exec(head.toString('utf8', 0, read))
    if (match) return JSON.parse(match[1]!) as string
  }
  return undefined
}

/**
 * Renomme les dossiers de transcripts Claude (`<claudeDir>/projects/<slug du cwd>`) vers
 * le slug du nouveau cwd. Claude retrouve une session par ce dossier : sans ce renommage,
 * aucune session d'avant le déménagement ne se reprend.
 *
 * Quand le dossier cible existe déjà, les fichiers y sont versés un à un, sans écraser.
 */
export function renameClaudeProjectDirs(
  claudeDir: string,
  mappings: PathMapping[],
  options: { dryRun?: boolean } = {},
): RewriteReport {
  const report = emptyReport()
  const projects = join(claudeDir, 'projects')
  if (!existsSync(projects)) return report
  const relocated = claudeDirRelocator(mappings)
  for (const name of readdirSync(projects)) {
    const target = relocated(projects, name)
    if (!target) continue
    report.changes.push({ kind: 'dossier', target: `${join(projects, name)} → ${target}`, count: 1 })
    if (options.dryRun) continue
    const from = join(projects, name)
    const to = join(projects, target)
    if (!existsSync(to)) {
      renameSync(from, to)
      continue
    }
    for (const entry of readdirSync(from)) {
      if (existsSync(join(to, entry))) report.conflicts.push(`${join(from, entry)} : déjà présent dans ${to}`)
      else renameSync(join(from, entry), join(to, entry))
    }
  }
  return report
}

/**
 * Remet d'aplomb les liens entre un dépôt et ses worktrees : `git worktree repair`
 * réécrit `.git/worktrees/<nom>/gitdir` et le fichier `.git` de chaque worktree.
 * Les chemins sont les nouveaux, déjà réécrits en base.
 */
export function repairGitWorktrees(repo: string, worktrees: string[], options: { dryRun?: boolean } = {}): RewriteReport {
  const report = emptyReport()
  if (!existsSync(join(repo, '.git'))) return report
  const present = worktrees.filter((p) => existsSync(join(p, '.git')))
  if (options.dryRun) {
    report.changes.push({ kind: 'git', target: `git worktree repair ${repo}`, count: present.length })
    return report
  }
  try {
    execFileSync('git', ['-C', repo, 'worktree', 'repair', ...present], { stdio: 'pipe' })
    report.changes.push({ kind: 'git', target: `git worktree repair ${repo}`, count: present.length })
  } catch (err) {
    report.conflicts.push(`git worktree repair ${repo} : ${String((err as { stderr?: Buffer }).stderr ?? err).trim()}`)
  }
  return report
}

export function mergeReports(...reports: RewriteReport[]): RewriteReport {
  return {
    changes: reports.flatMap((r) => r.changes),
    conflicts: reports.flatMap((r) => r.conflicts),
  }
}

/** Ce qui ne va pas après un repointage. Vide quand tout est en place. */
export interface RelocationCheck {
  /** Valeurs qui contiennent encore un ancien préfixe, par `table.colonne`. */
  leftovers: RewriteReport['changes']
  /** Chemins enregistrés introuvables sur le disque. */
  missing: { kind: 'projet' | 'worktree' | 'pièce jointe'; path: string }[]
  /** Dépôts ou worktrees que git ne reconnaît pas. */
  brokenGit: string[]
  /** Dossiers de transcripts Claude encore nommés d'après l'ancien chemin, tous comptes confondus. */
  staleClaudeDirs: string[]
}

/**
 * Vérifie une instance repointée : rien ne mentionne plus l'ancien préfixe, les projets,
 * worktrees et pièces jointes existent, et git s'y retrouve.
 *
 * Un worktree absent n'est pas forcément une erreur (supprimé à la main, jamais nettoyé
 * en base) : c'est à lire, pas à corriger d'office.
 */
export function checkRelocation(
  sqlite: SqliteHandle,
  mappings: PathMapping[],
  options: { claudeHomes?: string[] } = {},
): RelocationCheck {
  const leftovers = rewriteDatabase(sqlite, mappings, { dryRun: true }).changes
  const missing: RelocationCheck['missing'] = []
  const brokenGit: string[] = []

  const projects = sqlite
    .prepare(`SELECT workspace_path AS path FROM projects WHERE archived_at IS NULL AND workspace_path IS NOT NULL`)
    .all() as { path: string }[]
  for (const { path } of projects) {
    if (!existsSync(path)) missing.push({ kind: 'projet', path })
    else if (existsSync(join(path, '.git')) && !gitOk(path)) brokenGit.push(path)
  }
  const worktrees = sqlite.prepare(`SELECT path FROM worktrees WHERE removed_at IS NULL`).all() as { path: string }[]
  for (const { path } of worktrees) {
    if (!existsSync(path)) missing.push({ kind: 'worktree', path })
    else if (!gitOk(path)) brokenGit.push(path)
  }
  const attachments = sqlite.prepare(`SELECT storage_path AS path FROM attachments`).all() as { path: string }[]
  for (const { path } of attachments) {
    if (!existsSync(path)) missing.push({ kind: 'pièce jointe', path })
  }

  const staleClaudeDirs: string[] = []
  const relocated = claudeDirRelocator(mappings)
  for (const claudeHome of options.claudeHomes ?? []) {
    const projectsDir = join(claudeHome, 'projects')
    if (!existsSync(projectsDir)) continue
    for (const name of readdirSync(projectsDir)) {
      if (relocated(projectsDir, name)) staleClaudeDirs.push(join(projectsDir, name))
    }
  }
  return { leftovers, missing, brokenGit, staleClaudeDirs }
}

/** Git lit le dépôt et, pour un worktree, retrouve le dépôt principal et sa branche. */
function gitOk(path: string): boolean {
  try {
    // Pas de `git status` : sur 130 worktrees de plusieurs gigas, il relirait tout l'index.
    execFileSync('git', ['-C', path, 'rev-parse', '--verify', '--quiet', 'HEAD'], { stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

/** Où vivent, sur la nouvelle machine, les données à repointer. */
export interface RelocationTargets {
  /** La base de Solera, déjà ouverte. */
  sqlite: SqliteHandle
  /** Les dossiers de Solera, tels que la config les donne. */
  paths: Pick<Paths, 'data' | 'memory' | 'claudeAccounts' | 'codexAccounts' | 'grokAccounts' | 'terminals' | 'designSystems'>
  /** Le home de l'utilisateur du service, où vivent `.claude`, `.codex` et `.grok`. */
  home: string
  /** `$XDG_DATA_HOME`, où opencode range sa base. */
  xdgDataHome: string
}

/** Fichiers texte où un chemin peut traîner : configs, transcripts, marqueurs. */
const TEXT_FILE = /\.(json|jsonl|toml|md|txt|ya?ml)$/i
const SQLITE_FILE = /\.(sqlite|db)$/i

/** Les homes du CLI Claude : celui de l'utilisateur, et un par compte supplémentaire. */
export function claudeHomes(targets: Pick<RelocationTargets, 'home' | 'paths'>): string[] {
  return [join(targets.home, '.claude'), ...subdirs(targets.paths.claudeAccounts)]
}

/**
 * Repointe toute une instance : la base de Solera, ses fichiers, les données des CLI et
 * les liens git des projets et worktrees. À lancer service arrêté, après la copie.
 *
 * L'ordre compte : la base d'abord, parce que c'est elle qui donne les nouveaux chemins
 * des dépôts et des worktrees à réparer.
 */
export function relocateInstance(
  targets: RelocationTargets,
  mappings: PathMapping[],
  options: { dryRun?: boolean } = {},
): RewriteReport {
  const { sqlite, paths, home, xdgDataHome } = targets
  const dry = { dryRun: options.dryRun }
  const reports: RewriteReport[] = [rewriteDatabase(sqlite, mappings, { ...dry, label: 'solera.db' })]

  // Fichiers de Solera : terminaux, mémoire, design systems, homes des comptes CLI.
  // `terminals` et `design-systems` n'ont pas d'entrée dans la config : leurs
  // propriétaires (terminal-manager, main) les posent sous `data`.
  for (const dir of [paths.terminals, paths.memory, paths.designSystems]) {
    reports.push(rewriteTree(dir, mappings, { ...dry, include: (p) => TEXT_FILE.test(p) }))
  }

  // Les homes des CLI : celui par défaut, et un par compte supplémentaire.
  const codexHomes = [join(home, '.codex'), ...subdirs(paths.codexAccounts)]
  const grokHomes = [join(home, '.grok'), ...subdirs(paths.grokAccounts)]
  for (const dir of claudeHomes(targets)) {
    reports.push(renameClaudeProjectDirs(dir, mappings, dry))
    reports.push(rewriteTree(join(dir, 'projects'), mappings, { ...dry, include: (p) => TEXT_FILE.test(p) }))
    reports.push(rewriteTree(join(dir, 'settings.json'), mappings, dry))
  }
  reports.push(rewriteTree(join(home, '.claude.json'), mappings, dry))
  for (const dir of [...codexHomes, ...grokHomes]) {
    reports.push(rewriteTree(dir, mappings, { ...dry, include: (p) => TEXT_FILE.test(p) }))
    reports.push(rewriteSqliteFiles(dir, mappings, dry))
  }
  reports.push(rewriteSqliteFiles(join(xdgDataHome, 'opencode'), mappings, dry))

  // Git : la config et les liens de chaque dépôt, puis `worktree repair` pour finir.
  const rewritten = options.dryRun ? createRewriter(mappings) : (p: string) => p
  const projects = sqlite
    .prepare(`SELECT id, workspace_path AS path FROM projects WHERE workspace_path IS NOT NULL`)
    .all() as { id: string; path: string }[]
  const worktreeRows = sqlite
    .prepare(`SELECT project_id AS projectId, path FROM worktrees WHERE removed_at IS NULL`)
    .all() as { projectId: string; path: string }[]
  for (const project of projects) {
    const repo = rewritten(project.path)
    const gitDir = join(repo, '.git')
    if (!existsSync(gitDir) || !statSync(gitDir).isDirectory()) continue
    reports.push(rewriteTree(join(gitDir, 'config'), mappings, dry))
    reports.push(rewriteTree(join(gitDir, 'worktrees'), mappings, { ...dry, include: (p) => p.endsWith('/gitdir') }))
    const own = worktreeRows.filter((w) => w.projectId === project.id).map((w) => rewritten(w.path))
    for (const wt of own) reports.push(rewriteTree(join(wt, '.git'), mappings, dry))
    reports.push(repairGitWorktrees(repo, own, dry))
  }
  return mergeReports(...reports)
}

function subdirs(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(dir, e.name))
}

/** Les bases SQLite d'un dossier (pas récursif au-delà d'un niveau), réécrites une à une. */
function rewriteSqliteFiles(dir: string, mappings: PathMapping[], options: { dryRun?: boolean }): RewriteReport {
  const reports: RewriteReport[] = []
  const visit = (d: string, depth: number) => {
    if (!existsSync(d)) return
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name)
      if (entry.isDirectory() && depth > 0) visit(path, depth - 1)
      else if (entry.isFile() && SQLITE_FILE.test(entry.name)) {
        const db = openForeignDatabase(path)
        try {
          reports.push(rewriteDatabase(db, mappings, { ...options, label: path }))
        } finally {
          db.close()
        }
      }
    }
  }
  visit(dir, 1)
  return mergeReports(...reports)
}
