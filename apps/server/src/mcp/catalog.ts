import type { McpTool } from './tools.js'

/**
 * Les outils que le serveur sert lui-même. Chacun est déclaré dans son domaine avec
 * `defineTool` et ajouté ici ; tout autre nom part à l'ancien `.mjs` par le relais.
 * Ordre de portage : ADR 0004.
 */
export const PORTED_TOOLS: readonly McpTool[] = []
