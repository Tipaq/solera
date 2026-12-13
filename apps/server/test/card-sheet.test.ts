import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CardConversationDto, CardDto } from '@solera/protocol'

const { leadSession, sheetSessions } =
  await import('../../web/src/lib/card-sheet.js')
const session = (id: string, status: CardConversationDto['status'], createdAt: number, archivedAt: number | null = null) =>
  ({ id, status, createdAt, archivedAt }) as CardConversationDto
const card = (extra: Partial<CardDto> = {}) =>
  ({ parent: null, children: [], conversations: [], ...extra }) as CardDto
const loaded = (entry: CardConversationDto) => entry.status

test('fiche : les sessions de la carte, archivées exclues, la plus récente d’abord', () => {
  const sessions = sheetSessions(
    card({ conversations: [session('a', 'idle', 1), session('b', 'running', 3), session('c', 'idle', 2, 10)] }),
  )
  assert.deepEqual(sessions.map((entry) => entry.id), ['b', 'a'])
})

test('fiche : la session à ouvrir est la plus active, sinon la plus récente', () => {
  const idle = session('idle', 'idle', 5)
  const running = session('running', 'running', 4)
  const error = session('error', 'error', 3)
  const awaiting = session('awaiting', 'awaiting_input', 2)
  const interrupted = session('interrupted', 'interrupted', 1)
  assert.equal(leadSession([idle, running, error, awaiting], loaded)?.id, 'awaiting', 't’attend passe devant')
  assert.equal(leadSession([idle, running, error], loaded)?.id, 'error', 'puis en erreur')
  assert.equal(leadSession([idle, running, interrupted], loaded)?.id, 'running', 'puis tourne')
  assert.equal(leadSession([idle, interrupted], loaded)?.id, 'idle', 'sinon la plus récente')
  assert.equal(leadSession([], loaded), undefined)
})

test('fiche : l’état vivant du socket prime sur celui du chargement', () => {
  const first = session('first', 'idle', 2)
  const second = session('second', 'running', 1)
  const live = (entry: CardConversationDto) => (entry.id === 'first' ? 'awaiting_input' : 'idle')
  assert.equal(leadSession([first, second], live)?.id, 'first')
})
