/**
 * Comment un artefact se montre dans la vue : une affaire de nom de fichier autant que
 * de type. Le serveur range un `.html` ou un `.svg` comme du texte, et c'est l'extension
 * que l'agent a choisie qui dit ce qu'il a voulu livrer.
 */

export type ArtifactRender = 'markdown' | 'mermaid' | 'svg' | 'html' | 'text' | 'none'

export function renderKindOf(artifact: { filename: string; mimeType: string }): ArtifactRender {
  const name = artifact.filename.toLowerCase()
  if (/\.(md|markdown)$/.test(name) || artifact.mimeType === 'text/markdown') return 'markdown'
  if (/\.(mmd|mermaid)$/.test(name)) return 'mermaid'
  if (/\.svg$/.test(name) || artifact.mimeType === 'image/svg+xml') return 'svg'
  if (/\.html?$/.test(name) || artifact.mimeType === 'text/html') return 'html'
  if (/^text\/|^application\/(json|xml|x-yaml|yaml)$|\+(json|xml)$/.test(artifact.mimeType)) return 'text'
  return 'none'
}

/**
 * Le cadre d'un artefact HTML : des scripts, jamais l'origine de Solera.
 *
 * Sans `allow-same-origin`, le document a une origine opaque : ni cookies ni stockage de
 * Solera, et aucune requête à son API ne part avec la session. Pas de `allow-forms`,
 * `allow-popups` ni `allow-top-navigation` : il ne soumet rien et ne mène pas la page.
 */
export const HTML_SANDBOX = 'allow-scripts'

/**
 * Scripts, styles, polices et images viennent de n'importe quel CDN ; le réseau, lui, est
 * coupé : `connect-src 'none'` (fetch, XHR, WebSocket, beacon), `form-action 'none'`,
 * `base-uri 'none'`. Le document ne peut donc ni appeler Solera ni sortir ses données.
 */
export const HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' https:",
  "style-src 'unsafe-inline' https:",
  "font-src https: data:",
  "img-src https: data: blob:",
  "media-src https: data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/**
 * Le document à poser dans `srcdoc`, sa politique en tête. Posée avant tout le reste, elle
 * s'applique à tout ce que le document écrit ensuite ; une `<meta>` de plus ne peut que la
 * resserrer. Après un `<!doctype>` quand il y en a un : devant, il passerait en mode quirks.
 */
export function htmlArtifactDocument(source: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_CSP}">`
  const doctype = /^\s*<!doctype[^>]*>/i.exec(source)
  if (!doctype) return meta + source
  return doctype[0] + meta + source.slice(doctype[0].length)
}

/** Un SVG en `<img>` : les scripts n'y tournent jamais, et le document reste une image. */
export function svgDataUrl(source: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`
}
