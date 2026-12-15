import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import cookie from '@fastify/cookie'
import Fastify from 'fastify'
import { openDatabase, runMigrations } from '@solera/db'
import { LOGIN_WINDOW_MS, LoginThrottle } from '../src/auth/login-throttle.js'
import { dataPaths, loadConfig, parseTrustedProxies, type Config } from '../src/config.js'
import { HttpError, registerErrorHandler } from '../src/http/errors.js'
import { registerAuthRoutes } from '../src/http/routes/auth.js'

/** Les routes de connexion derrière le réglage de confiance donné, comme `buildApp` les monte. */
async function harness(t: TestContext, trustProxy: Config['server']['trustedProxies']) {
  const dir = await mkdtemp(join(tmpdir(), 'solera-login-throttle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { db, sqlite } = openDatabase(join(dir, 'test.sqlite'))
  runMigrations(db, fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url)))
  t.after(() => sqlite.close())

  const config = { paths: dataPaths(dir), sessionCookie: 'solera_session' } as unknown as Config
  const app = Fastify({ trustProxy })
  await app.register(cookie)
  registerErrorHandler(app)
  registerAuthRoutes(app, { db, config })
  t.after(() => app.close())
  return app
}

const DEFAULT = parseTrustedProxies(undefined)

const attempt = (
  app: Awaited<ReturnType<typeof harness>>,
  remoteAddress: string,
  forwardedFor?: string,
) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/login',
    remoteAddress,
    headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
    payload: { username: 'personne', password: 'mauvais mot de passe' },
  })

test('client direct : un X-Forwarded-For falsifié à chaque essai ne remet pas le compteur à zéro', async (t) => {
  const app = await harness(t, DEFAULT)
  const codes: number[] = []
  for (let i = 0; i < 6; i++) codes.push((await attempt(app, '203.0.113.5', `198.51.100.${i}`)).statusCode)
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429])
})

test('réseau local, sans proxy : un client en 192.168.x qui fait tourner son X-Forwarded-For finit bloqué', async (t) => {
  const app = await harness(t, DEFAULT)
  const codes: number[] = []
  for (let i = 0; i < 6; i++) codes.push((await attempt(app, '192.168.1.20', `198.51.100.${i}`)).statusCode)
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429])
})

test('derrière l’ingress du cluster (réglage du chart) : l’adresse retenue est celle que l’ingress a vue, pas celle que le client écrit', async (t) => {
  const app = await harness(t, parseTrustedProxies('loopback,10.42.0.0/16'))
  // L'ingress (adresse de pod) ajoute l'adresse réelle à la fin de l'en-tête reçu.
  const codes: number[] = []
  for (let i = 0; i < 6; i++) {
    codes.push((await attempt(app, '10.42.0.7', `10.0.0.${i}, 198.51.100.9`)).statusCode)
  }
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429])

  // Un autre client derrière le même ingress n'est pas bloqué : le compteur suit l'adresse
  // réelle, pas celle de l'ingress.
  assert.equal((await attempt(app, '10.42.0.7', '198.51.100.10')).statusCode, 401)
})

test('nombre de sauts : seul le dernier saut est cru', async (t) => {
  const app = await harness(t, parseTrustedProxies('1'))
  const codes: number[] = []
  for (let i = 0; i < 6; i++) {
    codes.push((await attempt(app, '203.0.113.1', `192.0.2.${i}, 198.51.100.9`)).statusCode)
  }
  assert.deepEqual(codes, [401, 401, 401, 401, 401, 429])
})

test('réglage : liste, nombre de sauts, valeur invalide', () => {
  assert.deepEqual(DEFAULT, ['loopback'])
  assert.deepEqual(parseTrustedProxies('loopback, 10.42.0.0/16'), ['loopback', '10.42.0.0/16'])
  assert.equal(parseTrustedProxies('2'), 2)
  assert.deepEqual(parseTrustedProxies(''), [])
  assert.throws(() => parseTrustedProxies('pas-une-adresse'), /pas-une-adresse/)
  assert.throws(() => parseTrustedProxies('10.0.0.0/99'), /10\.0\.0\.0\/99/)
})

test('réglage : `trusted_proxies` se lit du config.toml, et la variable d’environnement l’emporte', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'solera-trusted-proxies-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'config.toml')
  await writeFile(file, '[server]\ntrusted_proxies = ["127.0.0.1", "10.42.0.0/16"]\n')
  const saved = { config: process.env.SOLERA_CONFIG, proxies: process.env.SOLERA_TRUSTED_PROXIES }
  t.after(() => {
    for (const [key, value] of [['SOLERA_CONFIG', saved.config], ['SOLERA_TRUSTED_PROXIES', saved.proxies]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  process.env.SOLERA_CONFIG = file
  delete process.env.SOLERA_TRUSTED_PROXIES
  assert.deepEqual(loadConfig().server.trustedProxies, ['127.0.0.1', '10.42.0.0/16'])

  process.env.SOLERA_TRUSTED_PROXIES = '1'
  assert.equal(loadConfig().server.trustedProxies, 1)

  await writeFile(file, '[server]\ntrusted_proxies = ["n’importe quoi"]\n')
  delete process.env.SOLERA_TRUSTED_PROXIES
  assert.throws(() => loadConfig(), /adresse de proxy invalide/)
})

test('table bornée : les entrées expirées partent, puis les plus anciennes', () => {
  let now = 0
  const throttle = new LoginThrottle({ maxEntries: 3, now: () => now })
  throttle.check('a')
  throttle.check('b')
  throttle.check('c')
  assert.equal(throttle.size, 3)

  // Pleine : la plus ancienne cède sa place.
  throttle.check('d')
  assert.equal(throttle.size, 3)
  assert.equal(throttle.has('a'), false)

  // Expirées : balayées avant d'évincer quiconque.
  now = LOGIN_WINDOW_MS
  throttle.check('e')
  assert.equal(throttle.size, 1)
})

test('table bornée : une rafale d’adresses neuves n’évince pas un client bloqué', () => {
  let now = 0
  const throttle = new LoginThrottle({ maxEntries: 3, now: () => now })
  const tooMany = (err: unknown) => err instanceof HttpError && err.statusCode === 429
  for (let i = 0; i < 5; i++) throttle.check('a')
  assert.throws(() => throttle.check('a'), tooMany)

  for (let i = 0; i < 10; i++) {
    now += 1
    throttle.check(`rafale-${i}`)
  }
  assert.equal(throttle.size, 3)
  assert.throws(() => throttle.check('a'), tooMany)
})
