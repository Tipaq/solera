import assert from 'node:assert/strict'
import { test } from 'node:test'

const { HTML_CSP, HTML_SANDBOX, htmlArtifactDocument, renderKindOf, svgDataUrl } = await import('../../web/src/lib/artifact-render.js')

test('le rendu se choisit sur le nom du fichier', () => {
  const kind = (filename: string, mimeType = 'text/plain') => renderKindOf({ filename, mimeType })
  assert.equal(kind('notes.md'), 'markdown')
  assert.equal(kind('schema.SVG'), 'svg')
  assert.equal(kind('flux.mmd'), 'mermaid')
  assert.equal(kind('page.html'), 'html')
  assert.equal(kind('data.json', 'application/json'), 'text')
  assert.equal(kind('cv.pdf', 'application/pdf'), 'none')
})

test('un artefact HTML ne peut pas appeler l\'API de Solera', () => {
  // Origine opaque : pas d'allow-same-origin, donc ni cookie de session ni accès au parent.
  assert.deepEqual(HTML_SANDBOX.split(/\s+/), ['allow-scripts'])
  // Réseau coupé : fetch, XHR, WebSocket et beacon passent tous par connect-src.
  assert.match(HTML_CSP, /(?:^|; )connect-src 'none'(?:;|$)/)
  assert.match(HTML_CSP, /(?:^|; )default-src 'none'(?:;|$)/)
  assert.match(HTML_CSP, /form-action 'none'/)
  assert.doesNotMatch(HTML_CSP, /connect-src[^;]*(?:\*|https|'self')/)
})

test('la politique précède le contenu, sans faire perdre son doctype au document', () => {
  const plain = htmlArtifactDocument('<h1>Bonjour</h1><script>fetch("/api/me")</script>')
  assert.ok(plain.startsWith('<meta http-equiv="Content-Security-Policy"'))
  const typed = htmlArtifactDocument('<!DOCTYPE html>\n<html><body></body></html>')
  assert.ok(typed.startsWith('<!DOCTYPE html><meta http-equiv="Content-Security-Policy"'))
  assert.ok(typed.indexOf('Content-Security-Policy') < typed.indexOf('<html'))
})

test('un SVG devient une image : ses scripts ne tournent pas', () => {
  const url = svgDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  assert.ok(url.startsWith('data:image/svg+xml;charset=utf-8,'))
  assert.ok(!url.includes('<'))
})
