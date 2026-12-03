import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { git, GitError, gitLine, gitLines, gitOk, gitResult } from '../src/git/exec.js'

/** Le seul lanceur de git du serveur : ce qu'il rend, et ce qu'un échec devient. */

const repo = mkdtempSync(join(tmpdir(), 'solera-exec-'))
after(() => rmSync(repo, { recursive: true, force: true }))

const env = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@x' }

test('git rend la sortie ; un échec lève GitError avec le message de git et son code', async () => {
  await git(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'été.txt'), 'a\n')
  await git(repo, ['add', '.'])
  await git(repo, ['commit', '-q', '-m', 'un'], { env })

  // Un chemin accentué s'écrit tel quel, pas en octets échappés entre guillemets.
  assert.deepEqual(await gitLines(repo, ['ls-files']), ['été.txt'])

  await assert.rejects(git(repo, ['rev-parse', '--verify', 'nope']), (err: unknown) => {
    assert.ok(err instanceof GitError)
    assert.equal(err.code, 128)
    assert.match(err.message, /nope|Needed a single revision/)
    return true
  })
})

test('gitOk, gitLine et gitResult ne lèvent pas', async () => {
  assert.equal(await gitOk(repo, ['rev-parse', 'HEAD']), true)
  assert.equal(await gitOk(repo, ['rev-parse', '--verify', '--quiet', 'nope']), false)
  assert.equal(await gitLine(repo, ['branch', '--show-current']), 'main')
  assert.equal(await gitLine(repo, ['rev-parse', '--verify', '--quiet', 'nope']), null)

  const missing = await gitResult(join(repo, 'absent'), ['status'])
  assert.equal(missing.code, null)
  await assert.rejects(git(join(repo, 'absent'), ['status']), GitError)
})

test('l’entrée standard arrive à git', async () => {
  const oid = await git(repo, ['hash-object', '--stdin'], { input: 'a\n' })
  assert.equal(oid.trim(), (await git(repo, ['rev-parse', 'HEAD:été.txt'])).trim())
})
