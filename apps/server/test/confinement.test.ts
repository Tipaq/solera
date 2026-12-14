import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { MACHINE_WORKSPACE_ENVIRONMENT } from '@solera/protocol'
import { ConfinedEnvironment } from '../src/environments/confined/confined.js'
import { assertNoRunLaterLink } from '../src/environments/confined/run-later.js'
import { gitMounts } from '../src/environments/confined/git.js'
import { hostToolchain, installRootOf, isWithin } from '../src/environments/confined/paths.js'
import { agentSecrets, confinedEnv, confinementPlan } from '../src/environments/confined/plan.js'
import { sessionScope } from '../src/environments/confined/scope.js'
import { sealedPolicy } from '../src/environments/confined/sealed/policy.js'
import { sealedCa } from '../src/environments/confined/sealed/proxy.js'
import { bwrapProbeFailure, hideSharedTmp, linuxBackend, probeLinux, sealedRelayScript, serverSocat, srtFilesystem } from '../src/environments/confined/srt.js'
import { devcontainerConfigOf } from '../src/environments/devcontainer/tools.js'
import { EnvironmentUnavailableError } from '../src/environments/provider.js'
import { workspaceScope } from './environment-support.js'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })

/** Un dépôt d'un commit et un worktree lié, sous le home : là où vivent ceux de Solera. */
async function repoWithWorktree(t: TestContext) {
  const base = await realpath(await mkdtemp(join(homedir(), '.solera-confinement-test-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const repo = join(base, 'repo')
  const worktree = join(base, 'worktree')
  await mkdir(repo)
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.name', 'Tim')
  git(repo, 'config', 'user.email', 'tim@example.com')
  await writeFile(join(repo, 'a'), 'a')
  git(repo, 'add', '.')
  git(repo, 'commit', '-qm', 'a')
  git(repo, 'worktree', 'add', '-q', worktree)
  return { base, repo, worktree }
}

test('git : un worktree n’écrit que ses objets, ses refs, ses journaux et son propre dossier', async (t) => {
  const { repo, worktree } = await repoWithWorktree(t)
  const mounts = gitMounts(worktree)
  const common = join(repo, '.git')
  const admin = join(common, 'worktrees', 'worktree')
  assert.deepEqual(mounts.readable, [common])
  assert.deepEqual(mounts.writable, [join(common, 'objects'), join(common, 'refs'), join(common, 'logs'), admin])
  assert.deepEqual(mounts.protected, [
    join(worktree, '.git'),
    join(admin, 'commondir'),
    join(admin, 'gitdir'),
    join(admin, 'config.worktree'),
  ])

  // Un dépôt simple : son `.git` en entier, en lecture seule.
  assert.deepEqual(gitMounts(repo), { readable: [], writable: [], protected: [common] })

  // Hors dépôt : un `.git` vide, protégé, que la fermeture retirera.
  const loose = await realpath(await mkdtemp(join(tmpdir(), 'solera-loose-')))
  t.after(() => rm(loose, { recursive: true, force: true }))
  assert.deepEqual(gitMounts(loose), { readable: [], writable: [], protected: [join(loose, '.git')], placeholder: join(loose, '.git') })
  // Un sous-dossier de dépôt n'en reçoit pas : la portée le refuse.
  await mkdir(join(repo, 'sous'))
  assert.deepEqual(gitMounts(join(repo, 'sous')), { readable: [], writable: [], protected: [] })
  const codexHome = await mkdtemp(join(tmpdir(), 'solera-codex-'))
  t.after(() => rm(codexHome, { recursive: true, force: true }))
  const scope = { agent: 'codex' as const, workTrees: [], accountEnv: { CODEX_HOME: codexHome }, memoryDir: null, skillRoots: [], prototypesDir: null }
  assert.throws(() => sessionScope({ ...scope, cwd: join(repo, 'sous') }), (err: unknown) =>
    err instanceof EnvironmentUnavailableError && err.code === 'confinement_subfolder')
})

test('git : `config.worktree` et `packed-refs` créés vides, pour qu’un agent ne puisse pas les écrire', async (t) => {
  const { repo, worktree } = await repoWithWorktree(t)
  const configWorktree = join(repo, '.git', 'worktrees', 'worktree', 'config.worktree')
  assert.equal(existsSync(configWorktree), false)
  const packedRefs = join(repo, '.git', 'packed-refs')
  assert.equal(existsSync(packedRefs), false, 'un dépôt neuf n’en a pas')
  gitMounts(worktree)
  assert.equal(await readFile(configWorktree, 'utf8'), '')
  assert.equal(await readFile(packedRefs, 'utf8'), '', '`packed-refs` aussi, sans quoi il tomberait dans un tmpfs inscriptible')
})

test('plan : le dossier de travail inscriptible, le dossier commun lisible, ce qui redirige git protégé', async (t) => {
  const { repo, worktree } = await repoWithWorktree(t)
  const plan = confinementPlan({
    scope: { ...workspaceScope(worktree), readable: [join(worktree, 'a-l-interieur'), '/absent'] },
    path: '/usr/bin',
    home: homedir(),
    coveredRoots: ['/usr'],
    deniedRoots: [],
  })
  const common = join(repo, '.git')
  assert.deepEqual(plan.writable, [worktree, ...['objects', 'refs', 'logs', 'worktrees/worktree'].map((name) => join(common, name))])
  assert.deepEqual(plan.readable, [common], 'un chemin absent, ou déjà inscriptible, ne se remonte pas')
  assert.ok(plan.protected.includes(join(common, 'worktrees', 'worktree', 'commondir')))
  assert.equal(plan.env.GIT_AUTHOR_NAME, 'Tim')
  assert.equal(plan.env.GIT_COMMITTER_EMAIL, 'tim@example.com')
})

const RUN_LATER = ['.vscode', '.idea', '.claude', '.devcontainer', '.devcontainer.json', '.mcp.json', '.gitmodules']

test('exécutés plus tard : protégés, posés vides quand ils manquent, retirés avec le dernier confinement qui les tient', async (t) => {
  const { worktree } = await repoWithWorktree(t)
  await mkdir(join(worktree, '.vscode'))
  await writeFile(join(worktree, '.vscode', 'tasks.json'), '{}')
  const first = new ConfinedEnvironment(linuxBackend, workspaceScope(worktree))
  const second = new ConfinedEnvironment(linuxBackend, workspaceScope(worktree))
  t.after(() => Promise.all([first.close(), second.close()]))
  const plan = first.planFor('/usr/bin')
  for (const name of RUN_LATER) assert.ok(plan.protected.includes(join(worktree, name)), name)
  const absent = RUN_LATER.filter((name) => name !== '.vscode')
  assert.deepEqual(plan.placeholders.sort(), absent.map((name) => join(worktree, name)).sort(), 'ce qui existe n’est pas un emplacement')
  for (const name of absent) assert.ok((await stat(join(worktree, name))).isDirectory(), `${name} posé en dossier vide`)
  assert.equal(git(worktree, 'status', '--porcelain', '--untracked-files=all'), '?? .vscode/tasks.json\n', 'des dossiers vides, que git ne voit pas')
  assert.equal(devcontainerConfigOf(worktree), null, 'un `.devcontainer.json` vide n’est pas une configuration')

  // Un second bac à sable sur le même dossier les tient aussi : le premier qui se ferme
  // ne les retire pas sous lui.
  assert.deepEqual(second.planFor('/usr/bin').placeholders.sort(), plan.placeholders)
  await first.close()
  for (const name of absent) assert.ok(existsSync(join(worktree, name)), `${name} tenu par le second`)
  await second.close()
  for (const name of absent) assert.equal(existsSync(join(worktree, name)), false, `${name} retiré`)
  assert.equal(await readFile(join(worktree, '.vscode', 'tasks.json'), 'utf8'), '{}')
})

test('exécutés plus tard : un lien symbolique refusé, l’emplacement d’un serveur mort repris', async (t) => {
  const { worktree } = await repoWithWorktree(t)
  await symlink(join(worktree, 'ailleurs'), join(worktree, '.claude'))
  assert.throws(() => assertNoRunLaterLink(worktree), (err: unknown) =>
    err instanceof EnvironmentUnavailableError && err.code === 'confinement_run_later_link')
  await rm(join(worktree, '.claude'))

  // Laissés par un serveur mort : un dossier `.mcp.json` ne peut être qu'à nous, un
  // `.vscode` vide peut être à l'utilisateur.
  await mkdir(join(worktree, '.mcp.json'))
  await mkdir(join(worktree, '.vscode'))
  const environment = new ConfinedEnvironment(linuxBackend, workspaceScope(worktree))
  const plan = environment.planFor('/usr/bin')
  assert.ok(plan.placeholders.includes(join(worktree, '.mcp.json')))
  assert.ok(!plan.placeholders.includes(join(worktree, '.vscode')))
  assert.ok(plan.protected.includes(join(worktree, '.vscode')))
  await environment.close()
  assert.equal(existsSync(join(worktree, '.mcp.json')), false)
  assert.equal(existsSync(join(worktree, '.vscode')), true)
})

test('hors dépôt : le `.git` vide est tenu par chaque confinement ouvert', async (t) => {
  const loose = await realpath(await mkdtemp(join(tmpdir(), 'solera-loose-')))
  t.after(() => rm(loose, { recursive: true, force: true }))
  const first = new ConfinedEnvironment(linuxBackend, workspaceScope(loose))
  const second = new ConfinedEnvironment(linuxBackend, workspaceScope(loose))
  t.after(() => Promise.all([first.close(), second.close()]))
  assert.ok(first.planFor('/usr/bin').placeholders.includes(join(loose, '.git')))
  assert.ok(second.planFor('/usr/bin').placeholders.includes(join(loose, '.git')))
  await first.close()
  await first.close()
  assert.ok(existsSync(join(loose, '.git')), 'fermer deux fois ne le relâche pas deux fois')
  await second.close()
  assert.equal(existsSync(join(loose, '.git')), false)

  // Celui d'un serveur mort est repris, et part avec le confinement suivant.
  await writeFile(join(loose, '.git'), '')
  const third = new ConfinedEnvironment(linuxBackend, workspaceScope(loose))
  assert.ok(third.planFor('/usr/bin').placeholders.includes(join(loose, '.git')))
  await third.close()
  assert.equal(existsSync(join(loose, '.git')), false)
})

test("chaîne d'outils : jamais le home ni ses ancêtres, et le paquet entier d'un CLI npm", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'solera-toolchain-')))
  t.after(() => rm(base, { recursive: true, force: true }))
  const home = join(base, 'home')
  const bin = join(home, '.local', 'bin')
  const pkg = join(home, '.nvm', 'lib', 'node_modules', 'codex')
  await mkdir(join(pkg, 'bin'), { recursive: true })
  await mkdir(bin, { recursive: true })
  await writeFile(join(pkg, 'package.json'), '{}')
  await writeFile(join(pkg, 'bin', 'codex.js'), '')
  await symlink(join(pkg, 'bin', 'codex.js'), join(bin, 'codex'))
  assert.equal(installRootOf(join(pkg, 'bin', 'codex.js'), home), pkg)

  // Un faux `/usr/bin` : le vrai porte des liens vers `/opt` ou `/mnt` qui changent
  // d'une machine à l'autre (Chrome, Docker Desktop), et ouvriraient leurs dossiers.
  const usr = join(base, 'usr')
  const usrBin = join(usr, 'bin')
  await mkdir(usrBin, { recursive: true })
  const toolchain = hostToolchain({ path: [home, base, '/', bin, usrBin].join(':'), home, coveredRoots: [usr], deniedRoots: [] })
  assert.deepEqual(toolchain.pathEntries, [bin, usrBin])
  assert.deepEqual(toolchain.readableDirs.sort(), [bin, pkg].sort())

  const denied = hostToolchain({ path: `/mnt/c/Windows:${bin}`, home, coveredRoots: [], deniedRoots: ['/mnt'] })
  assert.deepEqual(denied.pathEntries, [bin])

  // Le `node_modules/.bin` d'un projet n'ouvre pas le projet.
  const project = join(home, 'projet')
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(project, 'node_modules', '.bin'), { recursive: true })
  const inRepo = hostToolchain({ path: `${join(project, 'node_modules', '.bin')}:${bin}`, home, coveredRoots: [], deniedRoots: [] })
  assert.deepEqual(inRepo.pathEntries, [bin])

  // nvm, pyenv, asdf s'installent par `git clone` : leurs versions restent lisibles.
  const nvmBin = join(home, '.nvm', 'versions', 'node', 'v22', 'bin')
  await mkdir(nvmBin, { recursive: true })
  await mkdir(join(home, '.nvm', '.git'))
  assert.deepEqual(hostToolchain({ path: nvmBin, home, coveredRoots: [], deniedRoots: [] }).pathEntries, [nvmBin])
  // Mais un `~/bin` qui est un dépôt de dotfiles, non.
  await mkdir(join(bin, '.git'))
  assert.deepEqual(hostToolchain({ path: bin, home, coveredRoots: [], deniedRoots: [] }).pathEntries, [])
})

test("variables : ce que Solera ajoute passe, l'environnement du serveur et ses sockets non", () => {
  const host = { PATH: '/usr/bin', GH_TOKEN: 'secret', LANG: 'fr_FR.UTF-8', LC_ALL: 'C', SSH_AUTH_SOCK: '/run/ssh' }
  const env = confinedEnv(
    { ...host, CLAUDE_CODE_OAUTH_TOKEN: 'token', SOLERA_PROJECT_ID: 'p', SSH_AUTH_SOCK: '/autre' },
    host,
    { HOME: '/home/agent' },
  )
  assert.deepEqual(env, {
    LANG: 'fr_FR.UTF-8',
    LC_ALL: 'C',
    CLAUDE_CODE_OAUTH_TOKEN: 'token',
    SOLERA_PROJECT_ID: 'p',
    HOME: '/home/agent',
  })
  assert.deepEqual(confinedEnv(undefined, host, {}), { LANG: 'fr_FR.UTF-8', LC_ALL: 'C' })
})

test('secrets (#403) : vide par défaut, seuls ceux que le projet nomme passent le nettoyage', () => {
  const host = { PATH: '/usr/bin', HOME: '/home/tim', GH_TOKEN: 'gh', NPM_TOKEN: 'npm', SSH_AUTH_SOCK: '/run/ssh', ANTHROPIC_API_KEY: 'k', SOLERA_X: 's' }
  assert.deepEqual(agentSecrets([], host), {})
  // Une variable absente de l'hôte ne passe pas, ni une réservée (elle mène à l'hôte, ou
  // Solera la pose lui-même), même nommée.
  const secrets = agentSecrets(['GH_TOKEN', 'ABSENT', 'SSH_AUTH_SOCK', 'HOME', 'PATH', 'ANTHROPIC_API_KEY', 'SOLERA_X'], host)
  assert.deepEqual(secrets, { GH_TOKEN: 'gh' })
  // Posés dans la portée, ils traversent `confinedEnv` ; le reste du serveur, non.
  assert.deepEqual(confinedEnv(host, host, secrets), { GH_TOKEN: 'gh' })
  assert.deepEqual(confinedEnv(host, host, agentSecrets([], host)), {})
})

const DIRS = { root: '/p', home: '/p/home', tmp: '/p/tmp' }
const paths = (entries: readonly unknown[] | undefined) => (entries ?? []).map((entry) => (entry as { path: string }).path)

test('srt (#645, #646) : tout refusé en lecture, le home de l’hôte compris, puis la portée rouverte', async (t) => {
  const { repo, worktree } = await repoWithWorktree(t)
  const plan = confinementPlan({
    scope: { ...workspaceScope(worktree), readable: ['/usr/share/doc'], writable: [] },
    path: '/usr/bin',
    home: homedir(),
    coveredRoots: ['/usr'],
    deniedRoots: ['/mnt'],
  })
  const fs = srtFilesystem({ plan, dirs: DIRS, extraReadable: ['/opt/cli', '/mnt/c/x'], systemDirs: ['/usr', '/mnt/wsl/resolv.conf'], deniedRoots: ['/mnt'] })
  // srt lit tout par défaut : sans ce refus, l'agent lirait `~/.ssh`, les comptes des CLI
  // et les données de Solera. Le test échoue si le refus ne couvre plus le home.
  const denyRead = paths(fs.denyRead)
  assert.ok(denyRead.some((path) => isWithin(homedir(), path)), 'le home de l’hôte est refusé')
  assert.ok(denyRead.includes('/'), 'les autres dépôts aussi, où qu’ils soient')
  const allowRead = paths(fs.allowRead)
  assert.ok(!allowRead.includes(homedir()), 'le home n’est jamais rouvert en entier')
  for (const path of ['/usr', '/usr/share/doc', '/opt/cli', '/mnt/wsl/resolv.conf', worktree]) assert.ok(allowRead.includes(path), path)
  // srt rouvre la lecture après l'écriture : un dossier lisible qui contient un dossier
  // inscriptible le recouvrirait en lecture seule, et le commit échouerait. Le dossier
  // commun git est donc rouvert par ses entrées.
  const allowWrite = paths(fs.allowWrite)
  for (const read of allowRead) {
    assert.ok(!allowWrite.some((write) => write !== read && isWithin(write, read)), `${read} recouvrirait un dossier inscriptible`)
  }
  const common = join(repo, '.git')
  for (const name of ['HEAD', 'config', 'hooks']) assert.ok(allowRead.includes(join(common, name)), name)
  assert.ok(!allowRead.includes(common))
  assert.ok(!allowRead.includes('/mnt/c/x'), 'un exécutable sous une racine cachée ne la rouvre pas')
  // Le tmp que srt garde pour lui est commun à toute la machine : caché et refusé.
  for (const shared of ['/tmp/claude', '/private/tmp/claude']) {
    assert.ok(denyRead.includes(shared) && paths(fs.denyWrite).includes(shared), shared)
  }
  // Un chemin, jamais un motif.
  for (const entry of [...fs.denyRead, ...(fs.allowRead ?? []), ...fs.allowWrite, ...fs.denyWrite]) {
    assert.equal((entry as { literal?: boolean }).literal, true)
  }
})

test('srt (#647, #648) : git et ce que l’hôte exécutera plus tard refusés en écriture, home et tmp privés inscriptibles', async (t) => {
  const { repo, worktree } = await repoWithWorktree(t)
  const environment = new ConfinedEnvironment(linuxBackend, workspaceScope(worktree))
  t.after(() => environment.close())
  const plan = environment.planFor('/usr/bin')
  const fs = srtFilesystem({ plan, dirs: DIRS, extraReadable: [], systemDirs: [], deniedRoots: [] })
  const allowWrite = paths(fs.allowWrite)
  const common = join(repo, '.git')
  assert.deepEqual(allowWrite, [worktree, ...['objects', 'refs', 'logs', 'worktrees/worktree'].map((name) => join(common, name)), '/p/home', '/p/tmp'])
  const denyWrite = paths(fs.denyWrite)
  for (const path of [join(worktree, '.git'), join(common, 'worktrees', 'worktree', 'commondir'), ...RUN_LATER.map((name) => join(worktree, name))]) {
    assert.ok(denyWrite.includes(path), path)
  }
})

test('srt : la commande composée garde le réseau de l’hôte et tient l’arbre dans un espace de PID', { skip: process.platform !== 'linux' && 'Linux seulement' }, async () => {
  const plan = { toolchain: { pathEntries: [], readableDirs: [], symlinks: [] }, readable: [], writable: [], protected: [], homeLinks: [], env: {}, placeholders: [] }
  const dirs = { root: tmpdir(), home: tmpdir(), tmp: tmpdir() }
  await mkdir('/tmp/claude', { recursive: true }).catch(() => undefined)
  const wrapped = await linuxBackend.wrap(plan, dirs, { command: 'echo', args: ['a b', "c'd"], env: {} }, [])
  linuxBackend.done()
  assert.equal(wrapped.command, '/bin/sh')
  const line = wrapped.args[1]!
  assert.match(line, /^exec (\S*\/)?bwrap /u)
  // Ce que srt ne doit pas faire tant qu'il n'est pas initialisé : couper le réseau, ou
  // filtrer les sockets Unix. Une montée de srt qui le changerait casse ici.
  assert.ok(!line.includes('--unshare-net'), 'le réseau reste celui de l’hôte')
  assert.ok(!line.includes('apply-seccomp'), 'pas de filtre des sockets Unix')
  for (const flag of ['--ro-bind / /', '--unshare-pid', '--die-with-parent', '--new-session']) assert.ok(line.includes(flag), flag)
  // Le tmp commun de srt, recouvert après tous ses montages (#735).
  assert.ok(line.includes(' --tmpfs /tmp/claude --remount-ro /tmp/claude -- '), line)
})

test('srt (#735) : /tmp/claude recouvert juste avant la fin des options de bwrap, montages en ligne ou par fichier', () => {
  const cover = '--tmpfs /tmp/claude --remount-ro /tmp/claude'
  assert.equal(
    hideSharedTmp("/usr/bin/bwrap --ro-bind / / --bind '/w/a -- b' '/w/a -- b' --tmpfs /tmp/claude --bind /tmp/claude /tmp/claude --dev /dev -- /usr/bin/sh -c 'exec echo -- '\"'\"'x'\"'\"''"),
    `/usr/bin/bwrap --ro-bind / / --bind '/w/a -- b' '/w/a -- b' --tmpfs /tmp/claude --bind /tmp/claude /tmp/claude --dev /dev ${cover} -- /usr/bin/sh -c 'exec echo -- '"'"'x'"'"''`,
  )
  assert.equal(
    hideSharedTmp(`/bin/sh -c 'exec 3<"$1" && shift && exec "$@"' srt-args /proc/self/fd/9 bwrap --new-session --args 3 --dev /dev -- /usr/bin/sh -c ''`),
    `/bin/sh -c 'exec 3<"$1" && shift && exec "$@"' srt-args /proc/self/fd/9 bwrap --new-session --args 3 --dev /dev ${cover} -- /usr/bin/sh -c ''`,
  )
  assert.equal(hideSharedTmp('bwrap --setenv X -- --dev /dev -- sh -c x'), `bwrap --setenv X -- --dev /dev ${cover} -- sh -c x`, 'une valeur `--` ne clôt rien')
  assert.throws(() => hideSharedTmp('bwrap --ro-bind / / sh'), /no end of bwrap options/u)
})

test('bwrap : un bubblewrap sans `--disable-userns` refusé, AppArmor reconnu', () => {
  assert.equal(bwrapProbeFailure('bwrap: Unknown option --disable-userns', false).code, 'confinement_bwrap_too_old')
  assert.equal(bwrapProbeFailure('bwrap: No permissions to create new namespace', true).code, 'confinement_userns_blocked')
  assert.deepEqual(bwrapProbeFailure('bwrap: autre chose', false), { code: 'confinement_failed', detail: 'bwrap: autre chose' })
})

test('portée de session : un compte est exigé, OpenCode refusé, les transcripts de Claude survivent au home privé', async (t) => {
  const { worktree } = await repoWithWorktree(t)
  const base = { cwd: worktree, workTrees: [], memoryDir: null, skillRoots: [], prototypesDir: null }
  const refusal = (code: string) => (err: unknown) =>
    err instanceof EnvironmentUnavailableError && err.code === code && err.params?.environment === 'machine.workspace'
  assert.throws(() => sessionScope({ ...base, agent: 'opencode', accountEnv: {} }), refusal('confinement_agent_unsupported'))
  assert.throws(() => sessionScope({ ...base, agent: 'claude', accountEnv: {} }), refusal('confinement_account_required'))
  assert.throws(() => sessionScope({ ...base, agent: 'codex', accountEnv: {} }), refusal('confinement_account_required'))

  const codex = sessionScope({ ...base, agent: 'codex', accountEnv: { CODEX_HOME: '/data/codex-accounts/a' } })
  assert.ok(codex.writable.includes('/data/codex-accounts/a'))
  // Les secrets du projet (#403) rejoignent les variables de la portée ; l'identité git prime.
  // Le compte de la session est passé à part, par la requête : un secret du même nom
  // ne le remplace pas.
  const withSecrets = sessionScope({ ...base, agent: 'codex', accountEnv: { CODEX_HOME: '/a', OPENAI_API_KEY: 'compte' }, secrets: { GH_TOKEN: 'gh', GIT_CONFIG_COUNT: 'x', OPENAI_API_KEY: 'serveur' } })
  assert.equal(withSecrets.env.GH_TOKEN, 'gh')
  assert.equal(withSecrets.env.GIT_CONFIG_COUNT, '2')
  assert.equal(withSecrets.env.OPENAI_API_KEY, undefined)
  assert.equal(codex.env.GH_TOKEN, undefined)

  const claudeDir = await mkdtemp(join(tmpdir(), 'solera-claude-config-'))
  t.after(() => rm(claudeDir, { recursive: true, force: true }))
  await writeFile(join(claudeDir, 'CLAUDE.md'), 'consignes')
  const previous = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  t.after(() => (previous === undefined ? delete process.env.CLAUDE_CONFIG_DIR : (process.env.CLAUDE_CONFIG_DIR = previous)))
  const claude = sessionScope({ ...base, agent: 'claude', accountEnv: { CLAUDE_CODE_OAUTH_TOKEN: 't' } })
  const transcripts = join(claudeDir, 'projects', worktree.replace(/[^a-zA-Z0-9]/g, '-'))
  assert.ok(existsSync(transcripts))
  assert.ok(claude.writable.includes(transcripts))
  assert.deepEqual(claude.homeLinks, [
    { path: join('.claude', 'projects', transcripts.split('/').at(-1)!), target: transcripts },
    { path: join('.claude', 'CLAUDE.md'), target: join(claudeDir, 'CLAUDE.md') },
  ])
  assert.ok(claude.readable.includes(join(claudeDir, 'CLAUDE.md')))
  assert.ok(!claude.readable.some((path) => path.endsWith('.credentials.json')))
})

const bwrapUsable = process.platform === 'linux' && (await probeLinux()) === null

test('srt, pour de vrai : écrire et commiter dans le worktree, rien d’autre, le réseau ouvert, et tout tuer à la fermeture', { skip: !bwrapUsable && 'bwrap indisponible ici' }, async (t) => {
  const { repo, worktree } = await repoWithWorktree(t)
  const environment = new ConfinedEnvironment(linuxBackend, workspaceScope(worktree))
  t.after(() => environment.close())
  assert.deepEqual(environment.environment, MACHINE_WORKSPACE_ENVIRONMENT)
  const sh = async (script: string) => {
    const result = await environment.exec({ command: 'sh', args: ['-c', script], cwd: worktree, timeoutMs: 20_000 })
    return { ...result, stdout: result.stdout.trim() }
  }

  // Une branche libre de l'hôte survit à `git pack-refs` : sans `packed-refs` en lecture
  // seule, il l'écrirait dans un tmpfs puis supprimerait la ref libre sur l'hôte.
  git(repo, 'branch', 'autre')
  assert.notEqual((await sh('git pack-refs --all')).code, 0, 'pack-refs échoue')
  assert.ok(existsSync(join(repo, '.git', 'refs', 'heads', 'autre')), 'la branche de l’hôte existe toujours')
  const commit = await sh('echo b > b && git add b && git commit -qm b && git log --format=%an -1')
  assert.equal(commit.stdout, 'Tim', `commit : ${commit.stderr}`)
  assert.equal(git(worktree, 'log', '--format=%s', '-1'), 'b\n', 'le commit est sur l’hôte')
  // Tout ce qui ferait exécuter du code à git sur l'hôte, ou le redirigerait vers une
  // config que l'agent écrirait.
  const common = join(repo, '.git')
  const escapes = [
    'git config core.fsmonitor "touch /tmp/pwned"',
    `echo x > ${common}/hooks/pre-commit`,
    `mv ${common}/hooks ${common}/ailleurs`,
    `echo x > ${common}/worktrees/worktree/commondir`,
    // Posé vide par le confinement : un fichier en lecture seule, plus un trou dans un tmpfs.
    `echo x > ${common}/packed-refs`,
    `echo x > ${common}/worktrees/worktree/config.worktree`,
    `mv ${common}/worktrees/worktree ${common}/worktrees/w2`,
    'echo x > .git',
    // Ce que l'hôte exécute plus tard : présent ou posé vide, rien ne s'y écrit.
    'echo x > .vscode/tasks.json',
    'echo x > .mcp.json',
    'echo x > .claude/settings.json',
    'rmdir .devcontainer',
    'mv .gitmodules ailleurs',
    // Un espace de noms imbriqué contournerait les montages en lecture seule.
    'unshare -U true',
  ]
  for (const script of escapes) assert.notEqual((await sh(script)).code, 0, script)
  // Ce qui n'existe pas encore dans le dossier commun : srt l'a caché sous un tmpfs et
  // n'en a rouvert que les entrées présentes. L'agent peut y créer un fichier, mais dans
  // ce tmpfs, privé au bac à sable : rien n'arrive sur l'hôte.
  const absent = {
    [`echo ../evil > ${common}/commondir`]: join(common, 'commondir'),
    [`mkdir -p ${common}/modules/m && echo x > ${common}/modules/m/config`]: join(common, 'modules'),
    [`mkdir ${common}/worktrees/autre`]: join(common, 'worktrees', 'autre'),
  }
  for (const [script, path] of Object.entries(absent)) {
    await sh(script)
    assert.equal(existsSync(path), false, `${script} n’atteint pas l’hôte`)
  }
  assert.equal(await readFile(join(common, 'config'), 'utf8').then((text) => text.includes('fsmonitor')), false)
  assert.equal(git(worktree, 'status', '--porcelain'), '', 'git de l’hôte lit toujours le worktree')

  const privateRoot = (environment as unknown as { dirs: { root: string } }).dirs.root
  assert.equal((await sh('echo $HOME')).stdout, join(privateRoot, 'home'))
  assert.equal((await sh('echo x > "$HOME/f" && echo y > "$TMPDIR/f" && cat "$HOME/f" "$TMPDIR/f"')).stdout, 'x\ny', 'home et tmp privés inscriptibles')
  // Les identifiants de l'hôte et les données de Solera, présents ou non sur cette machine.
  const hidden = ['.ssh', '.claude', '.codex', '.grok', '.config/gh', '.gitconfig', '.local/share/solera/solera.db', '.local/share/solera/secret.key']
  for (const name of hidden) {
    assert.notEqual((await sh(`test -e ${join(homedir(), name)}`)).code, 0, `${name} est caché`)
  }
  // Le home de l'hôte est caché sous un tmpfs propre au bac à sable : y écrire n'atteint pas l'hôte.
  await sh(`echo x > ${join(homedir(), '.solera-pwned')}`)
  assert.equal(existsSync(join(homedir(), '.solera-pwned')), false)
  // Un autre dépôt, hors du home : le tmp de l'hôte, où vivent aussi les dossiers privés
  // des autres sessions.
  const other = await realpath(await mkdtemp(join(tmpdir(), 'solera-autre-depot-')))
  t.after(() => rm(other, { recursive: true, force: true }))
  await writeFile(join(other, 'secret'), 'x')
  assert.notEqual((await sh(`cat ${join(other, 'secret')}`)).code, 0, 'un autre dossier de l’hôte est caché')
  // Le tmp de srt, commun à tous les bacs à sable, n'est pas une voie entre sessions.
  await mkdir('/tmp/claude', { recursive: true }).catch(() => undefined)
  // srt le remonte toujours depuis l'hôte (un chemin à lui, codé en dur) ; recouvert
  // après lui (#735), rien ne s'y lit ni ne s'y écrit, ni fichier neuf ni fichier existant.
  await writeFile('/tmp/claude/solera-confinement-test-hote', 'hote').catch(() => undefined)
  t.after(() => rm('/tmp/claude/solera-confinement-test-hote', { force: true }))
  assert.notEqual((await sh('cat /tmp/claude/solera-confinement-test-hote')).code, 0, '/tmp/claude de l’hôte caché')
  assert.notEqual((await sh('echo x > /tmp/claude/solera-confinement-test')).code, 0, '/tmp/claude refusé en écriture')
  assert.notEqual((await sh('echo x > /tmp/claude/solera-confinement-test-hote')).code, 0, 'un fichier de l’hôte non plus')
  assert.equal(existsSync('/tmp/claude/solera-confinement-test'), false)
  assert.equal(await readFile('/tmp/claude/solera-confinement-test-hote', 'utf8'), 'hote')

  // Le réseau de l'hôte, boucle locale comprise : c'est par elle que passe le MCP de
  // Solera. srt le filtrerait si on l'initialisait ; ce test le fige ouvert.
  const server = createServer((_request, response) => response.end('pong'))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = (server.address() as AddressInfo).port
  const fetched = await sh(`node -e "fetch('http://127.0.0.1:${port}').then((r) => r.text()).then(console.log)"`)
  assert.equal(fetched.stdout, 'pong', `réseau ouvert : ${fetched.stderr}`)
  // Les sockets Unix aussi (l'IPC de `tsx`) : pas de filtre seccomp.
  const socket = await sh(`node -e "require('net').createServer().listen(process.env.TMPDIR + '/s', function () { this.close() })"`)
  assert.equal(socket.code, 0, `socket Unix : ${socket.stderr}`)

  // Une pièce jointe arrive par une copie dans le tmp privé, pas par son dossier.
  const attachment = join(repo, 'piece.txt')
  await writeFile(attachment, 'contenu')
  const [shared] = await environment.shareAttachments([
    { id: 'a1', filename: '../piece.txt', path: attachment, inlineImage: false },
  ])
  assert.equal(shared!.path, join(privateRoot, 'tmp', 'solera-attachments', 'a1', 'piece.txt'))
  assert.equal((await sh(`cat ${shared!.path}`)).stdout, 'contenu')

  // S8 : un processus sorti de sa session par `setsid` meurt aussi avec le bac à sable.
  environment.spawn({ command: 'sh', args: ['-c', 'sleep 3141 & sleep 3142 & setsid sleep 3143 & wait'], cwd: worktree })
  await new Promise((resolve) => setTimeout(resolve, 1000))
  const sleeping = () => execFileSync('sh', ['-c', 'pgrep -a -x sleep | grep -c "sleep 314[123]" || true'], { encoding: 'utf8' }).trim()
  assert.equal(sleeping(), '3')
  assert.ok(existsSync(privateRoot))
  await environment.close()
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(sleeping(), '0', 'tout ce que la session a lancé est mort')
  assert.equal(existsSync(privateRoot), false, 'le home et le tmp privés sont effacés')
})

test('srt, hors dépôt : pas de `git init` pour l’agent, et le `.git` posé repart à la fermeture', { skip: !bwrapUsable && 'bwrap indisponible ici' }, async (t) => {
  const loose = await realpath(await mkdtemp(join(homedir(), '.solera-confinement-test-')))
  t.after(() => rm(loose, { recursive: true, force: true }))
  const environment = new ConfinedEnvironment(linuxBackend, workspaceScope(loose))
  t.after(() => environment.close())
  const result = await environment.exec({
    command: 'sh',
    args: ['-c', 'git init -q && git config core.fsmonitor "touch pwned"'],
    cwd: loose,
    timeoutMs: 20_000,
  })
  assert.notEqual(result.code, 0)
  assert.equal(existsSync(join(loose, '.git', 'config')), false)
  assert.equal((await environment.exec({ command: 'sh', args: ['-c', 'echo ok > fichier'], cwd: loose, timeoutMs: 20_000 })).code, 0)
  await environment.close()
  assert.equal(existsSync(join(loose, '.git')), false, 'le `.git` vide est retiré')
  assert.equal(existsSync(join(loose, 'fichier')), true)
})

test('srt, sealed (#630) : la commande composée coupe le réseau et lance le relais devant le CLI', { skip: process.platform !== 'linux' && 'Linux seulement' }, async () => {
  const plan = { toolchain: { pathEntries: [], readableDirs: [], symlinks: [] }, readable: [], writable: [], protected: [], homeLinks: [], env: {}, placeholders: [] }
  const dirs = { root: tmpdir(), home: tmpdir(), tmp: tmpdir() }
  const sealed = { socket: join(tmpdir(), 'egress', 'proxy.sock'), dir: join(tmpdir(), 'egress'), socat: '/usr/bin/socat', port: 3128 }
  const wrapped = await linuxBackend.wrap(plan, dirs, { command: 'echo', args: ['a'], env: {} }, [], sealed)
  linuxBackend.done()
  const line = wrapped.args[1]!
  assert.ok(line.includes('--unshare-net'), 'plus aucune interface hors de la boucle locale')
  // Aucun pont de srt : il n'est jamais initialisé, seul notre relais mène dehors.
  assert.ok(!line.includes('claude-http-'), 'pas de pont de srt')
  assert.ok(line.includes('TCP4-LISTEN:3128,bind=127.0.0.1'), 'le relais écoute sur la boucle locale du bac à sable')
  assert.match(line, /UNIX-CONNECT:\S*proxy\.sock/u, 'et mène au socket du proxy')
  assert.match(sealedRelayScript(sealed), / 0100007F:0C38 00000000:0000 0A/u)
})

const socat = serverSocat()

test('srt, sealed pour de vrai (#630, #632) : réseau ouvert pendant la préparation, puis seulement le proxy', { skip: (!bwrapUsable || !socat) && 'bwrap ou socat indisponible ici' }, async (t) => {
  const { worktree } = await repoWithWorktree(t)
  const server = createServer((request, response) => response.end(`pong ${request.url}`))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = (server.address() as AddressInfo).port
  const dataDir = await mkdtemp(join(tmpdir(), 'solera-sealed-ca-'))
  t.after(() => rm(dataDir, { recursive: true, force: true }))
  const policy = sealedPolicy({ agent: 'claude', mcp: { host: '127.0.0.1', port } })
  const environment = new ConfinedEnvironment(linuxBackend, workspaceScope(worktree), undefined, { policy, ca: sealedCa(dataDir), socat: socat! })
  t.after(() => environment.close())
  assert.deepEqual(environment.environment, { toolchain: 'machine', profile: 'sealed' })
  const sh = async (script: string) => {
    const result = await environment.exec({ command: 'sh', args: ['-c', script], cwd: worktree, timeoutMs: 20_000 })
    return { ...result, stdout: result.stdout.trim() }
  }
  await assert.rejects(sh('true'), /has not been opened/u)
  await environment.open!()

  // Préparation : le réseau de l'hôte, comme `workspace`.
  const before = await sh(`curl -s --noproxy '*' http://127.0.0.1:${port}/install`)
  assert.equal(before.stdout, 'pong /install', `préparation : ${before.stderr}`)

  await environment.seal!()
  assert.match((await sh('echo $HTTPS_PROXY')).stdout, /^http:\/\/127\.0\.0\.1:3128$/u)
  // Le MCP de Solera, par le proxy, au chemin près.
  const mcp = await sh(`curl -s http://127.0.0.1:${port}/api/v1/mcp`)
  assert.equal(mcp.stdout, 'pong /api/v1/mcp', `MCP par le proxy : ${mcp.stderr}`)
  assert.equal((await sh(`curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:${port}/api/v1/health`)).stdout, '403')
  // Sans le proxy, plus rien : la boucle locale du bac à sable n'est pas celle de l'hôte.
  assert.notEqual((await sh(`curl -s --max-time 5 --noproxy '*' http://127.0.0.1:${port}/api/v1/mcp`)).code, 0, 'pas de réseau direct')
  // Un hôte hors liste : refusé par le proxy, en HTTP comme en HTTPS (CONNECT).
  assert.equal((await sh(`curl -s -o /dev/null -w '%{http_code}' http://example.org/`)).stdout, '403')
  assert.notEqual((await sh('curl -s --max-time 10 https://example.org/')).code, 0, 'CONNECT refusé')
  // La CA de la session est lisible ; la clé, non.
  assert.equal((await sh('test -r "$NODE_EXTRA_CA_CERTS" && test -r "$SSL_CERT_FILE"')).code, 0)
  assert.notEqual((await sh(`cat ${join(dataDir, 'sealed-ca', 'ca.key')}`)).code, 0, 'la clé de la CA est cachée')
})
