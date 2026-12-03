import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

/**
 * Les outils du vrai serveur MCP, appelés depuis une suite UI comme le ferait le CLI d'une
 * session. Depuis #365, une demande écrite à la main dans `agent_requests` n'est plus
 * traitée : il faut passer par la route, qui la règle au dépôt.
 *
 * Le serveur doit avoir le faux CLI Claude (`writeFakeClaude`) comme binaire de Claude,
 * `$FAKE_CLAUDE_LOG` posé dans `env`, et la session doit être une session Claude.
 */

/** Les jetons MCP des sessions déjà lancées, par conversation. */
const sessionTokens = new Map()

/**
 * Le jeton MCP d'une session : un message lui fait jouer un tour par le faux CLI Claude,
 * qui reçoit au lancement l'adresse du serveur MCP et ce jeton, et les consigne.
 */
export async function sessionToken(env, conversationId) {
  const known = sessionTokens.get(conversationId)
  if (known) return known
  const api = `http://127.0.0.1:${env.SOLERA_PORT}`
  const login = await fetch(`${api}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'alex', password: 'solera-demo' }),
  })
  const cookie = login.headers.getSetCookie().map((entry) => entry.split(';')[0]).join('; ')
  const before = await readFile(env.FAKE_CLAUDE_LOG, 'utf8').catch(() => '')
  const sent = await fetch(`${api}/api/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ clientMessageId: randomUUID(), text: 'Bonjour.' }),
  })
  assert.ok(sent.ok, await sent.text())
  for (let i = 0; i < 300; i++) {
    const token = /solera_mcp_[\w-]+/.exec((await readFile(env.FAKE_CLAUDE_LOG, 'utf8').catch(() => '')).slice(before.length))?.[0]
    if (token) {
      sessionTokens.set(conversationId, token)
      return token
    }
    await delay(100)
  }
  throw new Error(`La session ${conversationId} n'a pas reçu de jeton MCP.`)
}

/** Un appel d'outil sur le vrai serveur MCP, avec le jeton de la session, comme le ferait son CLI. */
export async function mcp(env, conversationId, name, args) {
  const response = await fetch(`http://127.0.0.1:${env.SOLERA_PORT}/api/v1/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await sessionToken(env, conversationId)}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  assert.ok(response.ok, await response.clone().text())
  return (await response.json()).result
}
