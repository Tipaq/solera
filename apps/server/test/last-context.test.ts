import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ConversationDto, ProjectDto } from '@solera/protocol'

const store = new Map<string, string>()
Object.assign(globalThis, {
  localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) },
})

const { lastContext } = await import('../../web/src/lib/last-context.js')

const projects = [{ id: 'p1' }] as ProjectDto[]
const conversations = [
  { id: 'c1', projectId: 'p1' },
  { id: 'c2', projectId: null },
] as ConversationDto[]
const resume = (path: string) => {
  store.set('solera.lastContext:u1', path)
  return lastContext('u1', projects, conversations)
}

test('lastContext : la page d’un projet et celle d’une carte se reprennent', () => {
  assert.equal(resume('/cartes/p1'), '/cartes/p1')
  assert.equal(resume('/cartes/p1?onglet=sessions'), '/cartes/p1?onglet=sessions')
  assert.equal(resume('/cartes/p1/474'), '/cartes/p1/474')
})

test('lastContext : un projet disparu, les réglages et l’ancien board ne se reprennent pas', () => {
  assert.equal(resume('/cartes/p2/3'), null)
  assert.equal(resume('/cartes/p1/reglages'), null)
  assert.equal(resume('/p/p1/board'), null)
})

test('lastContext : les fils, d’un projet ou libres, restent', () => {
  assert.equal(resume('/p/p1/c/c1'), '/p/p1/c/c1')
  assert.equal(resume('/p/p1/c/new'), '/p/p1/c/new')
  assert.equal(resume('/p/p1/c/c2'), null)
  assert.equal(resume('/c/c2'), '/c/c2')
})
