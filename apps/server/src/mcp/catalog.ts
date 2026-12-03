import { ACTION_TOOLS } from '../actions/mcp-tools.js'
import { shareArtifactTool } from '../artifacts/mcp-tools.js'
import { CARD_TOOLS } from '../cards/mcp-tools.js'
import { addCardNoteTool } from '../cards/note-mcp-tools.js'
import { CARD_READ_TOOLS } from '../cards/read-mcp-tools.js'
import { FILING_TOOLS } from '../conversations/filing-mcp-tools.js'
import { CONVERSATION_READ_TOOLS } from '../conversations/read-mcp-tools.js'
import { requestDecisionTool } from '../decisions/mcp-tools.js'
import { DESIGN_SYSTEM_TOOLS } from '../design-system/mcp-tools.js'
import { INSTRUCTIONS_TOOLS } from '../instructions/mcp-tools.js'
import { MEMORY_TOOLS } from '../memory/mcp-tools.js'
import { setProjectImageTool } from '../projects/mcp-tools.js'
import { REVIEW_TOOLS } from '../reviews/mcp-tools.js'
import { scheduleTaskTool } from '../scheduler/mcp-tools.js'
import { SESSION_TOOLS } from '../sessions/mcp-tools.js'
import { PEER_TOOLS } from '../sessions/peer-mcp-tools.js'
import { SESSION_READ_TOOLS } from '../sessions/read-mcp-tools.js'
import { WORKTREE_TOOLS } from '../worktrees/mcp-tools.js'
import type { McpTool } from './tools.js'

/**
 * Les outils que le serveur sert lui-même. Chacun est déclaré dans son domaine avec
 * `defineTool` et ajouté ici ; tout autre nom part à l'ancien `.mjs` par le relais.
 * Ordre de portage : ADR 0004.
 */
export const PORTED_TOOLS: readonly McpTool[] = [
  ...SESSION_TOOLS,
  ...REVIEW_TOOLS,
  requestDecisionTool,
  ...FILING_TOOLS,
  ...WORKTREE_TOOLS,
  ...ACTION_TOOLS,
  scheduleTaskTool,
  ...CARD_TOOLS,
  setProjectImageTool,
  shareArtifactTool,
  ...INSTRUCTIONS_TOOLS,
  ...MEMORY_TOOLS,
  ...PEER_TOOLS,
  addCardNoteTool,
  ...CONVERSATION_READ_TOOLS,
  ...SESSION_READ_TOOLS,
  ...CARD_READ_TOOLS,
  ...DESIGN_SYSTEM_TOOLS,
]
