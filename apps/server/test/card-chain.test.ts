import assert from 'node:assert/strict'
import { test } from 'node:test'

const { chainOf } = await import('../../web/src/components/cards/chain.js')

const card = (id: string, blockedBy: string[] = []) => ({ id, blockedBy: blockedBy.map((other) => ({ id: other })) })

test('la chaîne d’une carte remonte ses bloqueurs et descend ce qu’elle bloque', () => {
  const cards = [card('a'), card('b', ['a']), card('c', ['b']), card('d', ['a']), card('e', ['hors-vue'])]
  assert.deepEqual([...(chainOf(cards, 'b') ?? [])].sort(), ['a', 'b', 'c'])
  assert.deepEqual([...(chainOf(cards, 'a') ?? [])].sort(), ['a', 'b', 'c', 'd'])
  assert.deepEqual([...(chainOf(cards, 'e') ?? [])], ['e'])
  assert.equal(chainOf(cards, null), null)
})

test('la chaîne s’arrête sur un cycle', () => {
  const cards = [card('a', ['b']), card('b', ['a'])]
  assert.deepEqual([...(chainOf(cards, 'a') ?? [])].sort(), ['a', 'b'])
})
