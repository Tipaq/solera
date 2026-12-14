import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runnerHostMessageSchema, runnerServerMessageSchema, type RunnerLogLine } from '@solera/protocol'
import { LogRelay, parseStderr } from '../src/runner-host/log-relay.js'
import { LogIntake, runnerHostLogLinesDropped } from '../src/runner-hosts/log-intake.js'

/** Le relais des logs de l'hôte de runner au serveur (#668), sans connexion. */

function relay(options: Partial<ConstructorParameters<typeof LogRelay>[0]> = {}) {
  const batches: { lines: RunnerLogLine[]; dropped: number }[] = []
  let now = 0
  const r = new LogRelay({ send: (lines, dropped) => batches.push({ lines, dropped }) > 0, now: () => now, ...options })
  return { r, batches, tick: (ms: number) => (now += ms) }
}

test('une écriture sur stderr garde le label du CLI pour toutes ses lignes', () => {
  assert.deepEqual(parseStderr('[opencode conv-9] a\r\n\nb\n'), { source: 'opencode', conversationId: 'conv-9', lines: ['a', 'b'] })
  assert.deepEqual(parseStderr('[grok] c'), { source: 'grok', lines: ['c'] })
  assert.deepEqual(parseStderr('sans préfixe\n'), { source: 'stderr', lines: ['sans préfixe'] })
})

test('fermé, le relais garde ses lignes ; ouvert, il les envoie par lots bornés', () => {
  const { r, batches } = relay({ rate: { perSecond: 1000, burst: 1000 } })
  for (let i = 0; i < 250; i++) r.push('info', 'host', `l${i}`)
  assert.equal(batches.length, 0)
  r.setOpen(true)
  assert.deepEqual(
    batches.map((batch) => batch.lines.length),
    [200, 50],
  )
  r.close()
})

test('une ligne trop longue est tronquée, et dit sa longueur', () => {
  const { r, batches } = relay({ lineMax: 10 })
  r.push('warn', 'codex', 'x'.repeat(30), 'conv-1')
  r.setOpen(true)
  assert.equal(batches[0]?.lines[0]?.text, `${'x'.repeat(10)}… (30 caractères)`)
  assert.equal(batches[0]?.lines[0]?.conversationId, 'conv-1')
  // Toujours sous la borne que le serveur fait respecter.
  assert.ok(runnerHostMessageSchema.safeParse({ t: 'log', lines: batches[0]?.lines, dropped: 0 }).success)
})

test('au-delà du débit, les lignes sont jetées et comptées, puis le seau se remplit', () => {
  const { r, batches, tick } = relay({ rate: { perSecond: 2, burst: 3 } })
  for (let i = 0; i < 5; i++) r.push('info', 'host', `l${i}`)
  assert.equal(r.pendingDropped, 2)
  tick(1000)
  r.push('info', 'host', 'après')
  r.push('info', 'host', 'après 2')
  r.setOpen(true)
  assert.deepEqual(batches, [
    {
      lines: ['l0', 'l1', 'l2', 'après', 'après 2'].map((text) => ({ at: text.startsWith('après') ? 1000 : 0, level: 'info', source: 'host', text })),
      dropped: 2,
    },
  ])
  r.close()
})

function intake(rate: { perSecond: number; burst: number }) {
  const written: { level: string; fields: Record<string, unknown>; text: string }[] = []
  let now = 0
  const i = new LogIntake('k', { sink: (level, fields, text) => void written.push({ level, fields, text }), rate, now: () => now })
  i.version = '1.0'
  return { i, written, tick: (ms: number) => (now += ms) }
}

const line = (text: string, conversationId?: string): RunnerLogLine => ({
  at: 5,
  level: 'info',
  source: 'grok',
  text,
  ...(conversationId ? { conversationId } : {}),
})

test('le serveur borne le débit d’un hôte, compte les pertes et ne reprend que ses conversations', () => {
  // Un jeton pour le message, deux pour ses lignes.
  const { i, written } = intake({ perSecond: 1, burst: 3 })
  const before = runnerHostLogLinesDropped()
  i.receive({ t: 'log', lines: [line('a', 'mienne'), line('b', 'autre'), line('c')], dropped: 4 }, (id) => id === 'mienne')
  assert.deepEqual(written, [
    { level: 'info', fields: { runnerHost: 'k', runnerHostVersion: '1.0', source: 'grok', conversationId: 'mienne', hostTime: 5 }, text: 'a' },
    { level: 'info', fields: { runnerHost: 'k', runnerHostVersion: '1.0', source: 'grok', hostTime: 5 }, text: 'b' },
    {
      level: 'warn',
      fields: { runnerHost: 'k', runnerHostVersion: '1.0', source: 'runner-hosts', droppedByHost: 4, droppedByServer: 1 },
      text: 'hôte de runner k : 5 ligne(s) de log perdue(s)',
    },
  ])
  assert.equal(runnerHostLogLinesDropped() - before, 5)
})

test('des messages vides qui annoncent des pertes en boucle n’inondent pas le journal', () => {
  const { i, written, tick } = intake({ perSecond: 10, burst: 10 })
  const before = runnerHostLogLinesDropped()
  for (let n = 0; n < 1000; n++) i.receive({ t: 'log', lines: [], dropped: 1 }, () => false)
  // Un avertissement, puis plus rien dans l'intervalle ; seuls les messages lus sont crus.
  assert.equal(written.length, 1)
  assert.equal(runnerHostLogLinesDropped() - before, 10)
  tick(10_000)
  i.receive({ t: 'log', lines: [], dropped: 1 }, () => false)
  assert.equal(written.length, 2)
  assert.equal(written[1]?.fields.droppedByHost, 10)
  // Le schéma borne ce qu'un message peut annoncer.
  assert.equal(runnerHostMessageSchema.safeParse({ t: 'log', lines: [], dropped: 1e12 }).success, false)
})

test('un lot qui ne part pas, connexion en train de se fermer, est compté comme perdu', () => {
  let accept = false
  const batches: number[] = []
  const r = new LogRelay({
    send: (lines, dropped) => {
      if (accept) batches.push(lines.length, dropped)
      return accept
    },
  })
  r.push('info', 'host', 'a')
  r.push('info', 'host', 'b')
  r.setOpen(true)
  assert.equal(r.pendingDropped, 2)
  accept = true
  r.push('info', 'host', 'c')
  r.setOpen(true)
  assert.deepEqual(batches, [1, 2])
  r.close()
})

test('un champ inconnu du welcome est écarté sans échouer : un hôte d’avant #668 lit celui qui annonce des capacités', () => {
  // Le schéma d'un hôte ancien n'a pas `features` : zod l'écarte comme ici `futur`.
  const parsed = runnerServerMessageSchema.parse({ t: 'welcome', protocol: 1, ackedSeq: 0, features: ['log'], futur: 1 })
  assert.deepEqual(parsed, { t: 'welcome', protocol: 1, ackedSeq: 0, features: ['log'] })
})
