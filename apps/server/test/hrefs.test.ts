import assert from 'node:assert/strict'
import { test } from 'node:test'

const { milestoneHref, newSessionHref } = await import('../../web/src/lib/hrefs.js')
const { conversationPath } = await import('../../web/src/lib/conversation-route.js')

test('newSessionHref : un brouillon dans un projet, ou hors projet', () => {
  assert.equal(newSessionHref('p1'), '/p/p1/c/new')
  assert.equal(newSessionHref(null), '/c/new')
  assert.equal(newSessionHref(undefined, { agent: 'codex' }), '/c/new?agent=codex')
})

test('newSessionHref : les paramètres vides ne s’écrivent pas, les autres sont encodés', () => {
  assert.equal(newSessionHref('p1', { card: 'c-1' }), '/p/p1/c/new?card=c-1')
  assert.equal(newSessionHref('p1', { worktree: null }), '/p/p1/c/new')
  assert.equal(newSessionHref('p1', { worktree: 'w 1' }), '/p/p1/c/new?worktree=w+1')
  assert.equal(
    newSessionHref('p1', { split: 'c-1', mode: undefined, prompt: '/affiner #3 & plus' }),
    '/p/p1/c/new?split=c-1&prompt=%2Faffiner+%233+%26+plus',
  )
})

test('milestoneHref et conversationPath', () => {
  assert.equal(milestoneHref('p1', 12), '/p/p1/timeline/12')
  assert.equal(conversationPath({ id: 'x', projectId: 'p1' }), '/p/p1/c/x')
  assert.equal(conversationPath({ id: 'x', projectId: null }), '/c/x')
  assert.equal(conversationPath({ id: 'x' }), '/c/x')
})
