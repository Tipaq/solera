import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  attachments,
  conversationPaths,
  conversations,
  events,
  openDatabase,
  openForeignDatabase,
  projects,
  runMigrations,
  type SqliteHandle,
  users,
  worktrees,
} from '@solera/db'
import { dataPaths } from '../src/config.js'
import { transcriptFolderName } from '../src/agents/claude/transcript.js'
import {
  checkRelocation,
  createRewriter,
  relocateInstance,
  renameClaudeProjectDirs,
  rewriteDatabase,
  type RelocationTargets,
} from '../src/relocate/repoint.js'

test('un préfixe ne se remplace que sur une frontière de chemin', () => {
  const rewrite = createRewriter([{ from: '/home/tim-north', to: '/home/tim' }])
  assert.equal(rewrite('/home/tim-north'), '/home/tim')
  assert.equal(rewrite('/home/tim-north/projects/x'), '/home/tim/projects/x')
  assert.equal(rewrite('{"cwd":"/home/tim-north/a","b":"/home/tim-north"}'), '{"cwd":"/home/tim/a","b":"/home/tim"}')
  assert.equal(rewrite('cd /home/tim-north && ls'), 'cd /home/tim && ls')
  // Un autre dossier qui commence pareil n'est pas le même.
  assert.equal(rewrite('/home/tim-north2/x'), '/home/tim-north2/x')
  assert.equal(rewrite('/home/tim-north.bak'), '/home/tim-north.bak')
  assert.equal(rewrite('/srv/home/tim-northx'), '/srv/home/tim-northx')
})

test('plusieurs correspondances s’appliquent en une passe, la plus précise d’abord', () => {
  const rewrite = createRewriter([
    { from: '/home/a', to: '/home/b' },
    { from: '/mnt/c/Users/A/Projects', to: '/home/b/projects' },
    // Sans la passe unique, la sortie de la première serait reprise par celle-ci.
    { from: '/home/b', to: '/home/c' },
    { from: '/home/a/special', to: '/opt/special' },
  ])
  assert.equal(rewrite('/home/a/x'), '/home/b/x')
  assert.equal(rewrite('/home/b/x'), '/home/c/x')
  assert.equal(rewrite('/mnt/c/Users/A/Projects/vault'), '/home/b/projects/vault')
  assert.equal(rewrite('/home/a/special/y'), '/opt/special/y')
})

test('les dossiers de transcripts Claude suivent, sous leur forme en tirets', () => {
  const rewrite = createRewriter([{ from: '/home/tim-north', to: '/home/tim' }])
  assert.equal(transcriptFolderName('/home/tim-north/projects/solera'), '-home-tim-north-projects-solera')
  assert.equal(
    rewrite('/home/tim-north/.claude/projects/-home-tim-north-projects-solera/abc.jsonl'),
    '/home/tim/.claude/projects/-home-tim-projects-solera/abc.jsonl',
  )
  // Hors d'un chemin de transcripts, une suite de tirets n'est pas un chemin.
  assert.equal(rewrite('id -home-tim-north-x'), 'id -home-tim-north-x')
})

test('des chemins relatifs ou la racine sont refusés', () => {
  assert.throws(() => createRewriter([{ from: 'home/a', to: '/home/b' }]))
  assert.throws(() => createRewriter([{ from: '/', to: '/home/b' }]))
  assert.throws(() => createRewriter([{ from: '/home/a', to: 'C:\\b' }]))
})

test('un chemin Windows se repointe sous toutes ses écritures, avec des barres obliques', () => {
  const rewrite = createRewriter([
    { from: 'C:\\Users\\Tim P\\AppData\\Local\\Solera', to: '/home/tim/.local/share/solera-desktop' },
    { from: 'C:', to: '/mnt/c' },
    { from: 'D:\\', to: '/mnt/d' },
  ])
  // La colonne d'une pièce jointe, un payload JSON, un chemin à la Node.
  assert.equal(
    rewrite('C:\\Users\\Tim P\\AppData\\Local\\Solera\\data\\attachments\\2026\\01\\a.png'),
    '/home/tim/.local/share/solera-desktop/data/attachments/2026/01/a.png',
  )
  assert.equal(
    rewrite(JSON.stringify({ file_path: 'C:\\dev\\Mon projet\\src\\a.ts', text: 'ligne\nsuite' })),
    JSON.stringify({ file_path: '/mnt/c/dev/Mon projet/src/a.ts', text: 'ligne\nsuite' }),
  )
  assert.equal(rewrite('c:/dev/x'), '/mnt/c/dev/x')
  // Windows ne tient pas compte de la casse.
  assert.equal(rewrite('c:\\users\\tim p\\appdata\\local\\solera\\config.toml'), '/home/tim/.local/share/solera-desktop/config.toml')
  assert.equal(rewrite('D:\\x'), '/mnt/d/x')
  // Deux chemins sur une ligne : le premier n'avale pas le second.
  assert.equal(rewrite('C:\\a\\b, D:\\c'), '/mnt/c/a/b, /mnt/d/c')
  assert.equal(rewrite('C:\\a;D:\\c'), '/mnt/c/a;/mnt/d/c')
  // Une lettre de lecteur seule, ou un autre dossier qui commence pareil, ne bouge pas.
  assert.equal(rewrite('le lecteur C: est plein'), 'le lecteur C: est plein')
  assert.equal(rewrite('ABC:\\x'), 'ABC:\\x')
  assert.equal(rewrite('D:\\'), 'D:\\')
  // Dans un texte JSON, une barre inverse simple est un échappement, pas un séparateur.
  for (const json of [
    JSON.stringify({ text: 'Plan C:\nfaire' }),
    JSON.stringify({ text: 'Option D:"q"' }),
    JSON.stringify({ text: 'tab C:\tx', u: 'D:\u00e9' }),
  ]) {
    assert.equal(rewrite(json), json)
  }
  assert.equal(rewrite('C:\\Users\\Tim P\\AppData\\Local\\Solera2\\x'), '/mnt/c/Users/Tim P/AppData/Local/Solera2/x')
  // Le dossier de transcripts que Claude nomme d'après un cwd Windows.
  assert.equal(transcriptFolderName('C:\\dev\\p'), 'C--dev-p')
  assert.equal(rewrite('.claude/projects/C--dev-p/s.jsonl'), '.claude/projects/-mnt-c-dev-p/s.jsonl')
})

/** Les cibles d'un repointage pour un home de test, dossiers de Solera à leur place par défaut. */
function targetsOf(sqlite: SqliteHandle, home: string): RelocationTargets {
  const data = join(home, '.local/share/solera')
  return {
    sqlite,
    home,
    xdgDataHome: join(home, '.local/share'),
    paths: dataPaths(data),
  }
}

async function database(t: TestContext, dir: string) {
  const { db, sqlite } = openDatabase(join(dir, 'solera.db'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())
  db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
  return { db, sqlite }
}

test('la base est réécrite partout, recherche comprise, et une collision est signalée', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-repoint-db-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = await database(t, dir)
  db.insert(projects).values({
    id: 'p', name: 'p', workspacePath: '/home/old/projects/p', ownerId: 'owner', visibility: 'private', createdAt: 1,
  }).run()
  db.insert(conversations).values({
    id: 'c', projectId: 'p', userId: 'owner', title: 't', agent: 'claude', config: '{}', status: 'idle',
    createdAt: 1, updatedAt: 1,
  }).run()
  db.insert(events).values({
    conversationId: 'c', seq: 1, ts: 1, type: 'tool_call',
    payload: JSON.stringify({ input: { file_path: '/home/old/projects/p/src/a.ts' } }),
  }).run()
  db.insert(attachments).values({
    id: 'a', conversationId: 'c', userId: 'owner', filename: 'x.png', mimeType: 'image/png', sizeBytes: 1,
    storagePath: '/home/old/.local/share/solera/attachments/a', createdAt: 1,
  }).run()
  // Deux chemins qui n'en font plus qu'un : la clé primaire refuse le second.
  db.insert(conversationPaths).values([
    { conversationId: 'c', path: '/home/old/projects/p', lastTs: 1 },
    { conversationId: 'c', path: '/home/new/projects/p', lastTs: 1 },
  ]).run()
  sqlite.prepare(`INSERT INTO search_messages (text, conversation_id, seq, role, ts) VALUES (?, 'c', 1, 'user', 1)`)
    .run('regarde /home/old/projects/p/README.md')

  const mappings = [{ from: '/home/old', to: '/home/new' }]
  const dry = rewriteDatabase(sqlite, mappings, { dryRun: true })
  assert.ok(dry.changes.some((c) => c.target === 'projects.workspace_path'))
  assert.equal(sqlite.prepare(`SELECT workspace_path FROM projects`).pluck().get(), '/home/old/projects/p')

  const report = rewriteDatabase(sqlite, mappings)
  assert.equal(sqlite.prepare(`SELECT workspace_path FROM projects`).pluck().get(), '/home/new/projects/p')
  assert.match(sqlite.prepare(`SELECT payload FROM events`).pluck().get() as string, /"\/home\/new\/projects\/p\/src\/a\.ts"/)
  assert.equal(sqlite.prepare(`SELECT storage_path FROM attachments`).pluck().get(), '/home/new/.local/share/solera/attachments/a')
  assert.equal(
    sqlite.prepare(`SELECT count(*) FROM search_messages WHERE search_messages MATCH '"home/new"'`).pluck().get(),
    1,
  )
  assert.equal(report.conflicts.length, 1)
  assert.match(report.conflicts[0]!, /conversation_paths\.path/)
})

/**
 * Un déménagement de bout en bout : une instance montée sous `old/`, copiée telle quelle
 * sous `new/` comme le ferait rsync, puis repointée.
 */
test('une instance déplacée se repointe et passe la vérification', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'solera-repoint-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const oldHome = join(root, 'old')
  const newHome = join(root, 'new')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim()

  // L'ancienne machine : un dépôt, un worktree géré par Solera, les traces des CLI.
  const repo = join(oldHome, 'projects/p')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
  git(repo, 'config', 'credential.helper', `!${oldHome}/.local/share/solera/bin/solera-git-credential`)
  const dataDir = join(oldHome, '.local/share/solera')
  const wt = join(dataDir, 'worktrees/p/feat__x')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt)

  const slugDir = join(oldHome, '.claude/projects', transcriptFolderName(repo))
  mkdirSync(slugDir, { recursive: true })
  writeFileSync(join(slugDir, 's1.jsonl'), JSON.stringify({ cwd: repo, sessionId: 's1' }) + '\n')
  writeFileSync(join(oldHome, '.claude.json'), JSON.stringify({ projects: { [repo]: { allowedTools: [] } } }))
  mkdirSync(join(oldHome, '.codex'), { recursive: true })
  writeFileSync(join(oldHome, '.codex/config.toml'), `[projects."${repo}"]\ntrust_level = "trusted"\n`)
  mkdirSync(join(oldHome, '.local/share/opencode'), { recursive: true })
  {
    const { sqlite } = openDatabase(join(oldHome, '.local/share/opencode/opencode.db'))
    sqlite.exec(`CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT)`)
    sqlite.prepare(`INSERT INTO project VALUES ('x', ?)`).run(repo)
    sqlite.close()
  }
  mkdirSync(join(dataDir, 'terminals'), { recursive: true })
  writeFileSync(join(dataDir, 'terminals/t.json'), JSON.stringify({ cwd: wt }))
  mkdirSync(join(dataDir, 'attachments'), { recursive: true })
  writeFileSync(join(dataDir, 'attachments/a'), 'x')

  {
    const { db, sqlite } = openDatabase(join(dataDir, 'solera.db'))
    runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
    db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
    db.insert(projects).values({ id: 'p', name: 'p', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
    db.insert(worktrees).values({ id: 'w', projectId: 'p', name: 'feat/x', path: wt, baseRef: 'main', createdBy: 'owner', createdAt: 1 }).run()
    db.insert(attachments).values({
      id: 'a', userId: 'owner', filename: 'a', mimeType: 'text/plain', sizeBytes: 1,
      storagePath: join(dataDir, 'attachments/a'), createdAt: 1,
    }).run()
    sqlite.close()
  }

  // La copie : mêmes fichiers, autre home. Rien ne pointe encore au bon endroit.
  renameSync(oldHome, newHome)
  const newRepo = join(newHome, 'projects/p')
  const newWt = join(newHome, '.local/share/solera/worktrees/p/feat__x')
  assert.throws(() => git(newWt, 'rev-parse', 'HEAD'))

  const { sqlite } = openDatabase(join(newHome, '.local/share/solera/solera.db'))
  t.after(() => sqlite.close())
  const mappings = [{ from: oldHome, to: newHome }]
  const before = checkRelocation(sqlite, mappings, { claudeHomes: [join(newHome, '.claude')] })
  assert.ok(before.leftovers.length > 0 && before.missing.length > 0 && before.staleClaudeDirs.length === 1)

  const report = relocateInstance(
    targetsOf(sqlite, newHome),
    mappings,
  )
  assert.deepEqual(report.conflicts, [])

  const after = checkRelocation(sqlite, mappings, { claudeHomes: [join(newHome, '.claude')] })
  assert.deepEqual(after, { leftovers: [], missing: [], brokenGit: [], staleClaudeDirs: [] })

  // Git se retrouve dans les deux sens, et le helper de credentials suit.
  assert.equal(git(newWt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x')
  assert.match(git(newRepo, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${newWt}\\n`))
  assert.doesNotMatch(git(newRepo, 'worktree', 'list', '--porcelain'), /prunable/)
  assert.equal(git(newRepo, 'config', 'credential.helper'), `!${newHome}/.local/share/solera/bin/solera-git-credential`)

  // Les CLI : Claude retrouve sa session sous le nouveau slug, avec le bon cwd.
  const newSlugDir = join(newHome, '.claude/projects', transcriptFolderName(newRepo))
  assert.equal(JSON.parse(readFileSync(join(newSlugDir, 's1.jsonl'), 'utf8')).cwd, newRepo)
  assert.ok(!existsSync(join(newHome, '.claude/projects', transcriptFolderName(repo))))
  assert.ok(newRepo in JSON.parse(readFileSync(join(newHome, '.claude.json'), 'utf8')).projects)
  assert.match(readFileSync(join(newHome, '.codex/config.toml'), 'utf8'), new RegExp(`\\[projects\\."${newRepo}"\\]`))
  const oc = openForeignDatabase(join(newHome, '.local/share/opencode/opencode.db'))
  t.after(() => oc.close())
  assert.equal(oc.prepare(`SELECT worktree FROM project`).pluck().get(), newRepo)
  assert.equal(
    JSON.parse(readFileSync(join(newHome, '.local/share/solera/terminals/t.json'), 'utf8')).cwd,
    newWt,
  )
})

/**
 * Vers un pod Kubernetes : le home devient `/home/node` et les projets quittent
 * `~/projects` pour le volume `workspace`. Deux correspondances imbriquées, la plus
 * précise doit l'emporter partout, noms de dossiers Claude compris.
 */
test('vers un pod, les projets suivent le volume workspace et le reste le home', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'solera-repoint-pod-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const oldHome = join(root, 'home/tim')
  const newHome = join(root, 'home/node')
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim()

  const repo = join(oldHome, 'projects/p')
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init')
  const dataDir = join(oldHome, '.local/share/solera')
  const wt = join(dataDir, 'worktrees/p/feat__x')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/x', wt)
  for (const cwd of [repo, wt]) {
    const dir = join(oldHome, '.claude/projects', transcriptFolderName(cwd))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ cwd }) + '\n')
  }
  {
    const { db, sqlite } = openDatabase(join(dataDir, 'solera.db'))
    runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
    db.insert(users).values({ id: 'owner', username: 'owner', displayName: 'owner', passwordHash: '', createdAt: 1 }).run()
    db.insert(projects).values({ id: 'p', name: 'p', workspacePath: repo, ownerId: 'owner', visibility: 'private', createdAt: 1 }).run()
    db.insert(worktrees).values({ id: 'w', projectId: 'p', name: 'feat/x', path: wt, baseRef: 'main', createdBy: 'owner', createdAt: 1 }).run()
    sqlite.close()
  }

  // La copie dans les volumes du pod : `projects/` va dans `workspace/`.
  mkdirSync(join(root, 'home'), { recursive: true })
  renameSync(oldHome, newHome)
  renameSync(join(newHome, 'projects'), join(newHome, 'workspace'))
  const newRepo = join(newHome, 'workspace/p')
  const newWt = join(newHome, '.local/share/solera/worktrees/p/feat__x')

  const { sqlite } = openDatabase(join(newHome, '.local/share/solera/solera.db'))
  t.after(() => sqlite.close())
  const mappings = [
    { from: oldHome, to: newHome },
    { from: join(oldHome, 'projects'), to: join(newHome, 'workspace') },
  ]
  const report = relocateInstance(
    targetsOf(sqlite, newHome),
    mappings,
  )
  assert.deepEqual(report.conflicts, [])
  assert.deepEqual(checkRelocation(sqlite, mappings, { claudeHomes: [join(newHome, '.claude')] }), {
    leftovers: [], missing: [], brokenGit: [], staleClaudeDirs: [],
  })

  assert.equal(sqlite.prepare(`SELECT workspace_path FROM projects`).pluck().get(), newRepo)
  assert.equal(git(newWt, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feat/x')
  assert.match(git(newRepo, 'worktree', 'list', '--porcelain'), new RegExp(`worktree ${newWt}\\n`))
  for (const cwd of [newRepo, newWt]) {
    const file = join(newHome, '.claude/projects', transcriptFolderName(cwd), 's.jsonl')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).cwd, cwd)
  }
})

test('un dossier de transcripts se renomme d’après son cwd, pas d’après un nom ambigu', async (t) => {
  const claudeHome = await mkdtemp(join(tmpdir(), 'solera-repoint-slug-'))
  t.after(() => rm(claudeHome, { recursive: true, force: true }))
  const transcripts = (cwd: string | null, name = transcriptFolderName(cwd!)) => {
    const dir = join(claudeHome, 'projects', name)
    mkdirSync(dir, { recursive: true })
    if (cwd) writeFileSync(join(dir, 's.jsonl'), JSON.stringify({ type: 'user', cwd }) + '\n')
    return name
  }
  // `-home-tim` est aussi le début du nom tiré de `/home/tim-north` : seul le cwd tranche.
  const own = transcripts('/home/tim/p')
  const other = transcripts('/home/tim-north/p')
  const unread = transcripts(null, '-home-tim-q')

  const mappings = [{ from: '/home/tim', to: '/home/node' }]
  const dry = renameClaudeProjectDirs(claudeHome, mappings, { dryRun: true })
  assert.deepEqual(dry.changes.map((c) => c.target.split(' → ')[1]).sort(), ['-home-node-p', '-home-node-q'])
  const report = renameClaudeProjectDirs(claudeHome, mappings)
  assert.deepEqual(report.conflicts, [])
  assert.ok(existsSync(join(claudeHome, 'projects', '-home-node-p')))
  assert.ok(existsSync(join(claudeHome, 'projects', other)))
  assert.ok(!existsSync(join(claudeHome, 'projects', own)))
  // Sans transcript lisible, le préfixe du nom fait foi.
  assert.ok(existsSync(join(claudeHome, 'projects', '-home-node-q')))
  assert.ok(!existsSync(join(claudeHome, 'projects', unread)))
})

/**
 * Les données d'une app de bureau Windows recopiées dans WSL : la base et les comptes
 * rangés dans les données suivent, le home de l'utilisateur et les dépôts sous `/mnt/c` non.
 */
test('les données Windows recopiées dans WSL se repointent sans toucher au home ni aux dépôts', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'solera-repoint-windows-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const base = join(home, '.local/share/solera-desktop')
  const paths = dataPaths(join(base, 'data'))
  mkdirSync(paths.data, { recursive: true })
  const { db, sqlite } = await database(t, paths.data)
  const userData = 'C:\\Users\\me\\AppData\\Local\\Solera'
  db.insert(projects).values({
    id: 'p', name: 'p', workspacePath: 'C:\\dev\\p', ownerId: 'owner', visibility: 'private', createdAt: 1,
  }).run()
  db.insert(attachments).values({
    id: 'a', userId: 'owner', filename: 'x.png', mimeType: 'image/png', sizeBytes: 1,
    storagePath: `${userData}\\data\\attachments\\2026\\01\\a.png`, createdAt: 1,
  }).run()
  const account = join(paths.claudeAccounts, 'acc', 'projects', 'C--dev-p')
  mkdirSync(account, { recursive: true })
  writeFileSync(join(account, 's.jsonl'), JSON.stringify({ type: 'user', cwd: 'C:\\dev\\p' }) + '\n')
  mkdirSync(join(home, '.claude'), { recursive: true })
  const userSettings = JSON.stringify({ note: 'C:\\dev\\p' })
  writeFileSync(join(home, '.claude/settings.json'), userSettings)

  const configFile = join(base, 'config.toml')
  writeFileSync(configFile, '[backup]\ndir = "C:\\\\Backups\\\\solera"\n')

  const mappings = [{ from: userData, to: base }, { from: 'C:', to: '/mnt/c' }]
  const report = relocateInstance({ ...targetsOf(sqlite, home), paths, configFile }, mappings, { soleraOnly: true })
  assert.deepEqual(report.conflicts, [])
  assert.equal(sqlite.prepare(`SELECT workspace_path FROM projects`).pluck().get(), '/mnt/c/dev/p')
  assert.equal(sqlite.prepare(`SELECT storage_path FROM attachments`).pluck().get(), join(base, 'data/attachments/2026/01/a.png'))
  const moved = join(paths.claudeAccounts, 'acc', 'projects', '-mnt-c-dev-p', 's.jsonl')
  assert.equal(JSON.parse(readFileSync(moved, 'utf8')).cwd, '/mnt/c/dev/p')
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), userSettings)
  assert.equal(readFileSync(configFile, 'utf8'), '[backup]\ndir = "/mnt/c/Backups/solera"\n')
  assert.deepEqual(checkRelocation(sqlite, mappings).leftovers, [])
})
