import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { expectedSha256, verifyArchive } from '../src/update/checksum.js'

const NAME = 'solera-v0.30.0-linux-x64.tar.gz'
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

test('la somme attendue se lit au nom exact, en mode texte comme binaire', () => {
  const a = sha('a')
  const b = sha('b')
  const sums = `${a}  solera-v0.30.0-darwin-arm64.tar.gz\n${b} *${NAME}\n`
  assert.equal(expectedSha256(sums, NAME), b)
  assert.equal(expectedSha256(sums, 'solera-v0.30.0-darwin-arm64.tar.gz'), a)
  assert.equal(expectedSha256(sums, 'linux-x64.tar.gz'), null)
  assert.equal(expectedSha256(`${b.toUpperCase()}  ${NAME}\r\n`, NAME), b)
})

test("l'archive passe si sa somme concorde, échoue sinon ou si elle manque", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-checksum-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const archive = join(dir, 'solera.tar.gz')
  await writeFile(archive, 'contenu')

  await verifyArchive(archive, NAME, `${sha('contenu')}  ${NAME}\n`)
  await assert.rejects(verifyArchive(archive, NAME, `${sha('autre')}  ${NAME}\n`), /incorrecte/)
  await assert.rejects(verifyArchive(archive, NAME, `${sha('contenu')}  autre.tar.gz\n`), /absente/)
})
