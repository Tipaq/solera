import assert from 'node:assert/strict'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDatabase, runMigrations } from '@solera/db'

/**
 * Ce qu'une migration ne doit jamais faire : emporter le journal en silence.
 *
 * SQLite ne sait ni retirer un `NOT NULL` ni changer une contrainte. Une migration qui le
 * demande recrée la table — copier, `DROP`, renommer — et Drizzle écrit alors un
 * `PRAGMA foreign_keys=OFF` en tête du fichier. Ce pragma est un **non-opérant à
 * l'intérieur d'une transaction**, et le migrateur entoure tout le lot d'un `BEGIN` : il
 * ne désactive donc rien. Le `DROP TABLE` de la table mère part clés actives, et chaque
 * enfant en `ON DELETE CASCADE` est vidé. La migration réussit, la base reste cohérente,
 * et l'historique de toutes les conversations n'est plus là.
 *
 * C'est arrivé : la migration 0032 a vidé les 27 000 événements d'une instance de
 * développement, et aurait vidé les 115 000 de l'instance réelle au déploiement suivant.
 * Le test part donc d'une base peuplée *avant* la migration fautive, et vérifie ce que
 * personne ne regarde quand une migration dit « ok » : que les enfants sont toujours là.
 */

const MIGRATIONS = fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url))

/** La dernière migration qui recrée `conversations`, donc celle qui met le piège. */
const RECREATES_CONVERSATIONS = '0032_fil_libre'

/**
 * Un dossier de migrations tronqué juste avant `tag`, pour fabriquer une base d'avant.
 *
 * Le journal porte l'ordre ; tronquer les deux (fichiers et journal) donne un dossier
 * que Drizzle applique sans rien savoir de la suite.
 */
async function migrationsBefore(dir: string, tag: string): Promise<string> {
  const folder = join(dir, 'migrations')
  await cp(MIGRATIONS, folder, { recursive: true })
  const journalPath = join(folder, 'meta', '_journal.json')
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number; tag: string }[]
  }
  const cut = journal.entries.findIndex((entry) => entry.tag === tag)
  assert.notEqual(cut, -1, `migration ${tag} introuvable : le test garde un repère disparu`)
  const kept = journal.entries.slice(0, cut)
  await writeFile(journalPath, JSON.stringify({ ...journal, entries: kept }, null, 2))
  for (const name of await readdir(folder)) {
    if (!name.endsWith('.sql')) continue
    if (!kept.some((entry) => `${entry.tag}.sql` === name)) await rm(join(folder, name))
  }
  return folder
}

async function harness(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-migrations-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

test('une recréation de table ne vide pas les tables en cascade', async (t) => {
  const dir = await harness(t)
  const file = join(dir, 'test.sqlite')
  const before = await migrationsBefore(dir, RECREATES_CONVERSATIONS)

  // Une base d'avant la migration fautive, peuplée comme une vraie : une conversation,
  // son journal, et une pièce jointe. Les trois tables sont filles de `conversations`.
  const first = openDatabase(file)
  runMigrations(first.db, before)
  first.sqlite.exec(`
    INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
      VALUES ('u1', 'alex', 'Alex', '', 0, 1);
    INSERT INTO projects (id, owner_id, name, workspace_path, visibility, position, created_at)
      VALUES ('p1', 'u1', 'Projet', '/tmp/p1', 'private', 0, 1);
    INSERT INTO conversations (id, project_id, user_id, title, agent, config, status, created_at, updated_at)
      VALUES ('c1', 'p1', 'u1', 'Un fil', 'claude', '{}', 'idle', 1, 1);
    INSERT INTO events (conversation_id, seq, ts, type, payload)
      VALUES ('c1', 1, 1, 'message.user', '{}'), ('c1', 2, 2, 'message.assistant', '{}');
    INSERT INTO attachments (id, user_id, conversation_id, filename, mime_type, size_bytes, storage_path, created_at)
      VALUES ('a1', 'u1', 'c1', 'note.txt', 'text/plain', 3, '/tmp/a1', 1);
  `)
  first.sqlite.close()

  // Puis toutes les migrations, celle qui recrée `conversations` comprise.
  const { db, sqlite } = openDatabase(file)
  t.after(() => sqlite.close())
  runMigrations(db, MIGRATIONS)

  const count = (table: string) =>
    (sqlite.prepare(`select count(*) c from ${table}`).get() as { c: number }).c
  assert.equal(count('conversations'), 1, 'la conversation elle-même a survécu')
  assert.equal(count('events'), 2, 'le journal doit survivre à la recréation de sa table mère')
  assert.equal(count('attachments'), 1, 'les pièces jointes aussi')

  // Et la migration a bien fait son travail : un fil sans projet est désormais possible.
  sqlite
    .prepare(
      `INSERT INTO conversations (id, project_id, user_id, title, agent, config, status, created_at, updated_at)
       VALUES ('c2', NULL, 'u1', 'Fil libre', 'claude', '{}', 'idle', 1, 1)`,
    )
    .run()
  assert.equal(count('conversations'), 2)
})

test('retirer le drapeau « jalon » garde les cartes et leur arbre', async (t) => {
  const dir = await harness(t)
  const file = join(dir, 'test.sqlite')
  const before = await migrationsBefore(dir, '0091_sans_drapeau_jalon')

  // Un arbre d'avant le retrait : un jalon drapeauté, son enfant qui a lui-même une
  // enfant, et une idée de jalon seule.
  const first = openDatabase(file)
  runMigrations(first.db, before)
  first.sqlite.exec(`
    INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
      VALUES ('u1', 'alex', 'Alex', '', 0, 1);
    INSERT INTO projects (id, owner_id, name, workspace_path, visibility, position, created_at)
      VALUES ('p1', 'u1', 'Projet', '/tmp/p1', 'private', 0, 1);
    INSERT INTO cards (id, project_id, number, title, column, created_by, created_at, updated_at, parent_id, milestone)
      VALUES ('top', 'p1', 1, 'Jalon', 'todo', 'u1', 1, 1, NULL, 1),
             ('mid', 'p1', 2, 'Étape', 'todo', 'u1', 1, 1, 'top', 0),
             ('leaf', 'p1', 3, 'Sous-étape', 'todo', 'u1', 1, 1, 'mid', 0),
             ('idea', 'p1', 4, 'Idée', 'todo', 'u1', 1, 1, NULL, 1);
  `)
  first.sqlite.close()

  const { db, sqlite } = openDatabase(file)
  t.after(() => sqlite.close())
  runMigrations(db, MIGRATIONS)

  const columns = (sqlite.prepare('pragma table_info(cards)').all() as { name: string }[]).map((column) => column.name)
  assert.ok(!columns.includes('milestone'))
  const tree = Object.fromEntries(
    (sqlite.prepare('select id, parent_id from cards').all() as { id: string; parent_id: string | null }[]).map((row) => [row.id, row.parent_id]),
  )
  assert.deepEqual(tree, { top: null, mid: 'top', leaf: 'mid', idea: null })
})

test('rendre la cadence facultative garde les tâches planifiées et leurs tirs', async (t) => {
  const dir = await harness(t)
  const file = join(dir, 'test.sqlite')
  const before = await migrationsBefore(dir, '0076_tache_a_la_demande')

  // `scheduled_runs` est fille de `scheduled_tasks` en cascade : la recréation de la mère
  // ne doit pas emporter l'historique des tirs.
  const first = openDatabase(file)
  runMigrations(first.db, before)
  first.sqlite.exec(`
    INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
      VALUES ('u1', 'alex', 'Alex', '', 0, 1);
    INSERT INTO projects (id, owner_id, name, workspace_path, visibility, position, created_at)
      VALUES ('p1', 'u1', 'Projet', '/tmp/p1', 'private', 0, 1);
    INSERT INTO scheduled_tasks (id, project_id, user_id, name, agent, config, prompt, cadence, max_duration_minutes, next_run_at, created_at, updated_at)
      VALUES ('s1', 'p1', 'u1', 'Veille', 'claude', '{}', 'Sonde.', '{"kind":"cron","expression":"0 9 * * 1"}', 30, 5, 1, 1);
    INSERT INTO scheduled_runs (id, task_id, trigger, status, scheduled_for, started_at)
      VALUES ('r1', 's1', 'schedule', 'succeeded', 1, 1);
  `)
  first.sqlite.close()

  const { db, sqlite } = openDatabase(file)
  t.after(() => sqlite.close())
  runMigrations(db, MIGRATIONS)

  const task = sqlite.prepare("select cadence, on_demand, worktree_mode, next_run_at from actions where id = 's1'").get()
  // Une tâche d'avant se lançait déjà d'un clic, à la racine du projet.
  assert.deepEqual(task, { cadence: '{"kind":"cron","expression":"0 9 * * 1"}', on_demand: 1, worktree_mode: 'root', next_run_at: 5 })
  assert.equal((sqlite.prepare('select count(*) c from scheduled_runs').get() as { c: number }).c, 1)
})

test('fusionner actions et tâches planifiées garde les lignes, leurs tirs et leurs accords', async (t) => {
  const dir = await harness(t)
  const file = join(dir, 'test.sqlite')
  const before = await migrationsBefore(dir, '0104_fusion_actions_taches')

  // Une instance d'avant : une commande planifiée avec ses passages, une tâche d'agent
  // avec ses tirs et un accord durable. Les trois tables enfants pointent les deux mères.
  const first = openDatabase(file)
  runMigrations(first.db, before)
  first.sqlite.exec(`
    INSERT INTO users (id, username, display_name, password_hash, is_admin, created_at)
      VALUES ('u1', 'alex', 'Alex', '', 0, 1);
    INSERT INTO projects (id, owner_id, name, workspace_path, visibility, position, created_at)
      VALUES ('p1', 'u1', 'Projet', '/tmp/p1', 'private', 0, 1);
    INSERT INTO conversations (id, project_id, user_id, title, agent, config, status, created_at, updated_at)
      VALUES ('c1', 'p1', 'u1', 'Un fil', 'claude', '{}', 'idle', 1, 1);
    INSERT INTO project_actions (id, project_id, label, description, kind, command, subdir, url, approved_at, approved_kind, approved_command,
        on_demand, cadence, schedule_enabled, schedule_max_minutes, last_scheduled_at, next_run_at, stop_cadence, next_stop_at,
        placement, pinned_branch, agent_conversation_id, created_at, updated_at)
      VALUES ('a1', 'p1', 'Serveur', 'Le serveur de dev', 'service', 'pnpm dev', 'apps/web', 'http://h:{port}', 7, 'service', 'pnpm dev',
        0, '{"kind":"interval","minutes":60}', 1, 45, 11, 12, '{"kind":"cron","expression":"0 20 * * 1-5"}', 13,
        'branch', 'main', 'c1', 2, 3);
    INSERT INTO action_runs (id, action_id, project_id, trigger, conversation_id, cwd, status, exit_code, started_at, finished_at, excerpt)
      VALUES ('ar1', 'a1', 'p1', 'click', 'c1', '/tmp/p1', 'succeeded', 0, 5, 6, 'ok');
    INSERT INTO scheduled_tasks (id, project_id, scope, user_id, name, agent, config, prompt, cadence, on_demand, worktree_mode, overlap_policy,
        confined, max_duration_minutes, reply_timeout_minutes, enabled, created_by_conversation_id, check_script, check_timeout_seconds,
        check_approved_at, check_proposed_by, last_run_at, next_run_at, created_at, updated_at)
      VALUES ('t1', 'p1', 'project', 'u1', 'Veille', 'claude', '{"agent":"claude"}', 'Sonde.', '{"kind":"cron","expression":"0 9 * * 1"}', 0,
        'new', 'wait', 1, 20, 9, 0, 'c1', 'exit 0', 60, 8, 'c1', 21, 22, 4, 5);
    INSERT INTO scheduled_runs (id, task_id, conversation_id, trigger, status, scheduled_for, started_at, finished_at, summary, check_exit_code, check_output, check_duration_ms)
      VALUES ('r1', 't1', 'c1', 'schedule', 'succeeded', 1, 2, 3, 'fait', 0, 'sortie', 40);
    INSERT INTO scheduled_task_grants (id, task_id, tool_name, match, granted_by, conversation_id, granted_at)
      VALUES ('g1', 't1', 'Bash', 'ls', 'u1', 'c1', 9);
  `)
  first.sqlite.close()

  const { db, sqlite } = openDatabase(file)
  t.after(() => sqlite.close())
  runMigrations(db, MIGRATIONS)

  assert.deepEqual(sqlite.prepare('select name from sqlite_master where name in (?, ?)').all('project_actions', 'scheduled_tasks'), [])
  const row = (id: string) => sqlite.prepare('select * from actions where id = ?').get(id) as Record<string, unknown>

  // La commande : tout ce qu'elle portait, relu et planifié, et rien d'agent.
  assert.deepEqual(
    { ...row('a1'), approved_at: undefined },
    {
      ...row('a1'),
      id: 'a1', project_id: 'p1', type: 'command', label: 'Serveur', description: 'Le serveur de dev', kind: 'service', command: 'pnpm dev',
      subdir: 'apps/web', url: 'http://h:{port}', approved_kind: 'service', approved_command: 'pnpm dev', on_demand: 0,
      cadence: '{"kind":"interval","minutes":60}', schedule_enabled: 1, schedule_max_minutes: 45, last_scheduled_at: 11, next_run_at: 12,
      stop_cadence: '{"kind":"cron","expression":"0 20 * * 1-5"}', next_stop_at: 13, placement: 'branch', pinned_branch: 'main',
      agent_conversation_id: 'c1', agent: null, config: null, prompt: null, created_at: 2, updated_at: 3, approved_at: undefined,
    },
  )
  assert.equal(row('a1').approved_at, 7)

  // La tâche : ses colonnes d'agent, et celles qui ont changé de nom.
  const task = row('t1')
  assert.equal(task.type, 'agent')
  assert.equal(task.label, 'Veille')
  assert.equal(task.command, '')
  assert.equal(task.kind, 'task')
  assert.equal(task.user_id, 'u1')
  assert.equal(task.agent, 'claude')
  assert.equal(task.config, '{"agent":"claude"}')
  assert.equal(task.prompt, 'Sonde.')
  assert.equal(task.on_demand, 0)
  assert.equal(task.worktree_mode, 'new')
  assert.equal(task.overlap_policy, 'wait')
  assert.equal(task.confined, 1)
  assert.equal(task.schedule_max_minutes, 20)
  assert.equal(task.reply_timeout_minutes, 9)
  assert.equal(task.schedule_enabled, 0)
  assert.equal(task.agent_conversation_id, 'c1')
  assert.equal(task.check_script, 'exit 0')
  assert.equal(task.check_timeout_seconds, 60)
  assert.equal(task.check_approved_at, 8)
  assert.equal(task.check_proposed_by, 'c1')
  assert.equal(task.last_scheduled_at, 21)
  assert.equal(task.next_run_at, 22)
  assert.equal(task.approved_at, null)

  // Les enfants sont là, intacts, et pointent la table fusionnée.
  const runs = sqlite.prepare('select * from action_runs').all() as Record<string, unknown>[]
  assert.deepEqual(runs.map((run) => [run.id, run.action_id, run.excerpt]), [['ar1', 'a1', 'ok']])
  const fires = sqlite.prepare('select * from scheduled_runs').all() as Record<string, unknown>[]
  assert.deepEqual(fires.map((run) => [run.id, run.task_id, run.summary, run.check_output, run.check_duration_ms]), [['r1', 't1', 'fait', 'sortie', 40]])
  assert.deepEqual(sqlite.prepare('select id, task_id, tool_name, match from scheduled_task_grants').all(), [{ id: 'g1', task_id: 't1', tool_name: 'Bash', match: 'ls' }])
  assert.deepEqual(sqlite.pragma('foreign_key_check'), [])
  for (const table of ['action_runs', 'scheduled_runs', 'scheduled_task_grants']) {
    const targets = (sqlite.pragma(`foreign_key_list(${table})`) as { table: string }[]).map((fk) => fk.table)
    assert.ok(targets.includes('actions'), `${table} pointe actions`)
  }

  // La cascade tient toujours : retirer une action emporte ses passages ; une tâche, ses tirs et accords.
  sqlite.prepare("delete from actions where id = 'a1'").run()
  sqlite.prepare("delete from actions where id = 't1'").run()
  for (const table of ['action_runs', 'scheduled_runs', 'scheduled_task_grants']) {
    assert.equal((sqlite.prepare(`select count(*) c from ${table}`).get() as { c: number }).c, 0, table)
  }
})
