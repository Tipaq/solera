import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import type { SqliteHandle } from '@solera/db'

/**
 * Import d'une instance dans une autre : verser les conversations, projets et cartes
 * d'un Solera dans un autre, sans rien perdre de part et d'autre.
 *
 * Né du déménagement du PC vers le serveur (carte #320) : chacun avait vécu de son côté,
 * et la copie de l'un aurait effacé l'autre. Les clés sont des UUID, si bien que les
 * lignes de la source entrent telles quelles ; seuls changent les identifiants de ce qui
 * existe déjà des deux côtés :
 *
 * - l'utilisateur, retrouvé par son nom ;
 * - le projet, retrouvé par son dossier : deux instances qui suivent le même dépôt au
 *   même endroit n'en font qu'un, celui de la cible ;
 * - le compte Claude d'une conversation, retrouvé par son adresse. Les comptes, comme
 *   tous les secrets, sont chiffrés par la clé de chaque instance et ne voyagent pas.
 *
 * Une ligne dont la clé existe déjà dans la cible garde la version de la cible : l'import
 * se rejoue sans doubler. Les tables propres à l'instance (sessions de connexion,
 * réglages, secrets, bibliothèque de skills) ne sont pas importées.
 *
 * La source doit déjà parler les chemins de la cible : une source venue d'une autre
 * machine se repointe d'abord (`relocate/repoint.ts`).
 */

/** Tables propres à une instance : elles restent celles de la cible. */
const INSTANCE_TABLES = new Set([
  'users',
  'auth_sessions',
  'user_settings',
  'app_settings',
  'push_subscriptions',
  'secrets',
  'mcp_servers',
  'git_credentials',
  'claude_accounts',
  'codex_accounts',
  'grok_accounts',
  'api_tokens',
  'api_idempotency',
  'webhook_deliveries',
  'vault_index_state',
  'vault_links',
  'vault_notes',
  'skill_sources',
  'library_skills',
])

/** Réglages d'un projet : quand il existe déjà dans la cible, ce sont les siens. */
const PROJECT_SETTINGS_TABLES = new Set(['instructions', 'project_images', 'issue_sources'])

/** Dossiers de données importés, rangés par identifiant de conversation, projet ou empreinte. */
const DATA_DIRS = ['threads', 'attachments', 'artifacts', 'memory']

export interface ImportReport {
  /** Lignes ajoutées, et lignes laissées parce que leur clé existait déjà. */
  tables: { table: string; inserted: number; kept: number }[]
  /** Projets de la source et ce qu'ils deviennent. */
  projects: { name: string; source: string; target: string; merged: boolean }[]
  files: { copied: number; kept: number }
  /** Problèmes qui empêchent l'import (rien n'est écrit quand il y en a). */
  errors: string[]
}

export interface ImportSources {
  /** Base de la source, ouverte, au même schéma que la cible. */
  sqlite: SqliteHandle
  /** Répertoire de données de la source. */
  dataDir: string
  /** Homes Claude de la source, dont on verse les transcripts. */
  claudeHomes: string[]
}

export interface ImportTargets {
  sqlite: SqliteHandle
  dataDir: string
  /** Home Claude de la cible, où les transcripts sont attendus. */
  claudeHome: string
}

interface Column {
  name: string
  type: string
}

function quote(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/** Les tables de données, ordinaires puis virtuelles (index plein texte), sans leurs tables d'ombre. */
function tables(sqlite: SqliteHandle): { name: string; virtual: boolean }[] {
  const rows = sqlite.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table'`).all() as {
    name: string
    sql: string | null
  }[]
  const virtual = rows.filter((r) => /CREATE VIRTUAL TABLE/i.test(r.sql ?? '')).map((r) => r.name)
  return rows
    .map((r) => ({ name: r.name, virtual: virtual.includes(r.name) }))
    .filter(({ name }) => !name.startsWith('sqlite_') && !name.startsWith('__drizzle'))
    .filter(({ name }) => !virtual.some((v) => name.startsWith(`${v}_`)))
    .sort((a, b) => Number(a.virtual) - Number(b.virtual))
}

function foreignKeyViolations(sqlite: SqliteHandle, table: string): number {
  return (sqlite.pragma(`foreign_key_check(${quote(table)})`) as unknown[]).length
}

function columns(sqlite: SqliteHandle, table: string): Column[] {
  return sqlite.prepare(`PRAGMA table_info(${quote(table)})`).all() as Column[]
}

/** Colonnes qui désignent une ligne d'une autre table : clés étrangères, et les `*_id` sans contrainte. */
function referencing(sqlite: SqliteHandle, table: string, target: 'users' | 'projects', names: string[]): Set<string> {
  const fks = sqlite.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all() as { table: string; from: string }[]
  const out = new Set(fks.filter((f) => f.table === target).map((f) => f.from))
  for (const n of names) out.add(n)
  return out
}

function migrationCount(sqlite: SqliteHandle): number {
  try {
    return (sqlite.prepare(`SELECT count(*) AS n FROM __drizzle_migrations`).get() as { n: number }).n
  } catch {
    return 0
  }
}

/** Fait correspondre utilisateurs, projets et comptes Claude de la source à ceux de la cible. */
function matchIdentities(source: SqliteHandle, target: SqliteHandle, report: ImportReport) {
  const users = new Map<string, string>()
  const targetUsers = target.prepare(`SELECT id, username FROM users`).all() as { id: string; username: string }[]
  for (const u of source.prepare(`SELECT id, username FROM users`).all() as { id: string; username: string }[]) {
    const match = targetUsers.find((t) => t.username === u.username)
    if (match) users.set(u.id, match.id)
    else report.errors.push(`utilisateur « ${u.username} » absent de la cible : crée-le d'abord`)
  }

  const projects = new Map<string, string>()
  const targetProjects = target.prepare(`SELECT id, workspace_path AS path FROM projects`).all() as {
    id: string
    path: string | null
  }[]
  const sourceProjects = source.prepare(`SELECT id, name, workspace_path AS path FROM projects`).all() as {
    id: string
    name: string
    path: string | null
  }[]
  for (const p of sourceProjects) {
    const match = p.path ? targetProjects.find((t) => t.path === p.path) : undefined
    if (match) projects.set(p.id, match.id)
    report.projects.push({ name: p.name, source: p.id, target: match?.id ?? p.id, merged: Boolean(match) })
  }

  const accounts = new Map<string, string>()
  const targetAccounts = target.prepare(`SELECT id, email FROM claude_accounts WHERE email IS NOT NULL`).all() as {
    id: string
    email: string
  }[]
  for (const a of source.prepare(`SELECT id, email FROM claude_accounts`).all() as { id: string; email: string | null }[]) {
    const match = a.email ? targetAccounts.find((t) => t.email === a.email) : undefined
    if (match) accounts.set(a.id, match.id)
  }
  return { users, projects, accounts }
}

/**
 * Le compte Claude d'une conversation suit la correspondance par adresse. Sans
 * correspondant, le champ part : la session prend la connexion du CLI, comme pour un
 * compte supprimé, sans le message d'erreur à chaque tour.
 */
function remapConfig(config: unknown, accounts: Map<string, string>): unknown {
  if (typeof config !== 'string') return config
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(config) as Record<string, unknown>
  } catch {
    return config
  }
  if (typeof parsed.account !== 'string') return config
  const mapped = accounts.get(parsed.account)
  if (mapped) parsed.account = mapped
  else delete parsed.account
  return JSON.stringify(parsed)
}

/**
 * Verse les lignes de la source dans la cible, en une transaction. À blanc, la
 * transaction est annulée après avoir compté, contraintes vérifiées.
 */
function importRows(sources: ImportSources, targets: ImportTargets, report: ImportReport, dryRun: boolean): void {
  const source = sources.sqlite
  const target = targets.sqlite
  const ids = matchIdentities(source, target, report)
  if (report.errors.length > 0) return
  const mapUser = (v: unknown) => (typeof v === 'string' ? (ids.users.get(v) ?? v) : v)
  const mapProject = (v: unknown) => (typeof v === 'string' ? (ids.projects.get(v) ?? v) : v)

  const sourceTables = new Set(tables(source).map((t) => t.name))
  const rollback = new Error('à blanc')
  try {
    target.transaction(() => {
      // Les lignes arrivent table par table, dans un ordre qui ne suit pas les clés
      // étrangères : la vérification attend la fin de la transaction.
      target.pragma('defer_foreign_keys = ON')
      // Un index plein texte n'a pas de clé qui refuse un doublon : il ne reçoit que les
      // lignes des conversations que cet import ajoute.
      const newConversations = new Set<string>()
      const violationsBefore = new Map<string, number>()
      for (const { name: table, virtual } of tables(target)) {
        if (INSTANCE_TABLES.has(table) || !sourceTables.has(table)) continue
        if (!virtual) violationsBefore.set(table, foreignKeyViolations(target, table))
        const sourceCols = new Set(columns(source, table).map((c) => c.name))
        const cols = columns(target, table)
          .map((c) => c.name)
          .filter((c) => sourceCols.has(c))
        if (cols.length === 0) continue
        const userCols = referencing(target, table, 'users', cols.filter((c) => c === 'user_id' || c === 'owner_id'))
        const projectCols = referencing(target, table, 'projects', cols.filter((c) => c === 'project_id'))
        const insert = target.prepare(
          `INSERT OR IGNORE INTO ${quote(table)} (${cols.map(quote).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        )
        let inserted = 0
        let kept = 0
        for (const row of source.prepare(`SELECT ${cols.map(quote).join(', ')} FROM ${quote(table)}`).all() as Record<
          string,
          unknown
        >[]) {
          // Un projet fondu dans celui de la cible garde les réglages de la cible.
          if (table === 'projects' && ids.projects.has(row.id as string)) continue
          if (PROJECT_SETTINGS_TABLES.has(table) && ids.projects.has(row.project_id as string)) continue
          if (virtual && !newConversations.has(row.conversation_id as string)) {
            kept++
            continue
          }
          const values = cols.map((c) => {
            if (userCols.has(c)) return mapUser(row[c])
            if (projectCols.has(c)) return mapProject(row[c])
            if (table === 'conversations' && c === 'config') return remapConfig(row[c], ids.accounts)
            return row[c]
          })
          if (insert.run(...values).changes > 0) {
            inserted++
            if (table === 'conversations') newConversations.add(row.id as string)
          } else kept++
        }
        if (inserted > 0 || kept > 0) report.tables.push({ table, inserted, kept })
      }
      // Seules comptent les violations que l'import ajoute : la cible peut en avoir d'avant.
      for (const [table, before] of violationsBefore) {
        const after = foreignKeyViolations(target, table)
        if (after > before) report.errors.push(`${table} : ${after - before} ligne(s) désignent une ligne absente`)
      }
      if (report.errors.length > 0 || dryRun) throw rollback
    })()
  } catch (err) {
    if (err !== rollback) throw err
  }
}

/**
 * Copie un arbre sans rien écraser. `rename` adapte chaque chemin relatif (un dossier
 * nommé d'après un identifiant qui a changé).
 */
function copyTree(
  from: string,
  to: string,
  report: ImportReport,
  options: { dryRun: boolean; rename?: (relativePath: string) => string },
): void {
  if (!existsSync(from)) return
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (!entry.isFile()) continue
      const rel = relative(from, path)
      const dest = join(to, options.rename ? options.rename(rel) : rel)
      if (existsSync(dest)) {
        report.files.kept++
        continue
      }
      report.files.copied++
      if (options.dryRun) continue
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(path, dest)
    }
  }
  walk(from)
}

/**
 * Importe une instance dans la cible. Rien n'est écrit en base si une erreur est
 * relevée ; les fichiers ne sont copiés qu'après la base.
 */
export function importInstance(
  sources: ImportSources,
  targets: ImportTargets,
  options: { dryRun?: boolean } = {},
): ImportReport {
  const dryRun = options.dryRun ?? false
  const report: ImportReport = { tables: [], projects: [], files: { copied: 0, kept: 0 }, errors: [] }
  const behind = migrationCount(targets.sqlite) - migrationCount(sources.sqlite)
  if (behind !== 0) {
    report.errors.push(
      behind > 0
        ? `la source a ${behind} migration(s) de retard : ouvre-la une fois avec cette version de Solera`
        : `la source a ${-behind} migration(s) d'avance : mets d'abord la cible à jour`,
    )
    return report
  }

  importRows(sources, targets, report, dryRun)
  if (report.errors.length > 0) return report

  // Les dossiers rangés par identifiant suivent la correspondance : la mémoire d'un
  // projet fondu rejoint celle du projet de la cible, celle d'un utilisateur la sienne.
  const renamed = new Map<string, string>()
  for (const p of report.projects) if (p.merged) renamed.set(p.source, p.target)
  const users = targets.sqlite.prepare(`SELECT id, username FROM users`).all() as { id: string; username: string }[]
  for (const u of sources.sqlite.prepare(`SELECT id, username FROM users`).all() as { id: string; username: string }[]) {
    const match = users.find((t) => t.username === u.username)
    if (match && match.id !== u.id) renamed.set(u.id, match.id)
  }
  const rename = (rel: string) =>
    rel
      .split(sep)
      .map((part) => renamed.get(part) ?? part)
      .join(sep)
  for (const dir of DATA_DIRS) {
    copyTree(join(sources.dataDir, dir), join(targets.dataDir, dir), report, { dryRun, rename })
  }
  // Les transcripts Claude : rangés par cwd, et les cwd de la source sont déjà ceux de la cible.
  for (const home of sources.claudeHomes) {
    copyTree(join(home, 'projects'), join(targets.claudeHome, 'projects'), report, { dryRun })
  }
  return report
}
