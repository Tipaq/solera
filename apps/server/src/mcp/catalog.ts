import { ACTION_TOOLS } from '../actions/mcp-tools.js'
import { shareArtifactTool } from '../artifacts/mcp-tools.js'
import { CARD_TOOLS, createCardGlobalTool } from '../cards/mcp-tools.js'
import { addCardNoteGlobalTool, addCardNoteTool } from '../cards/note-mcp-tools.js'
import { CARD_READ_TOOLS, listCardsGlobalTool, readCardGlobalTool } from '../cards/read-mcp-tools.js'
import { FILING_TOOLS } from '../conversations/filing-mcp-tools.js'
import { readConversationGlobalTool } from '../conversations/global-read-mcp-tools.js'
import { CONVERSATION_READ_TOOLS, searchHistoryGlobalTool } from '../conversations/read-mcp-tools.js'
import { requestDecisionTool } from '../decisions/mcp-tools.js'
import { DESIGN_SYSTEM_TOOLS } from '../design-system/mcp-tools.js'
import { INSTRUCTIONS_GLOBAL_TOOLS, INSTRUCTIONS_TOOLS } from '../instructions/mcp-tools.js'
import { MEMORY_GLOBAL_TOOLS, MEMORY_TOOLS } from '../memory/mcp-tools.js'
import { listProjectsTool, setProjectImageTool } from '../projects/mcp-tools.js'
import { REVIEW_TOOLS } from '../reviews/mcp-tools.js'
import { scheduleTaskGlobalTool, scheduleTaskTool } from '../scheduler/mcp-tools.js'
import {
  interruptSessionTool,
  listModelsGlobalTool,
  replySessionTool,
  SESSION_TOOLS,
  sendSessionMessageGlobalTool,
  startSessionGlobalTool,
} from '../sessions/mcp-tools.js'
import { PEER_TOOLS } from '../sessions/peer-mcp-tools.js'
import { countActiveSessionsGlobalTool, listSessionsGlobalTool, SESSION_READ_TOOLS } from '../sessions/read-mcp-tools.js'
import { listWorktreesGlobalTool, WORKTREE_TOOLS } from '../worktrees/mcp-tools.js'
import type { McpTool } from './tools.js'

/**
 * Ce que sert un jeton d'API de portée `mcp` (`docs/mcp.md`), dans l'ordre de sa liste :
 * `list_projects` d'abord, les gestes sur une session à la fin. Le mode global ne passe
 * jamais par le relais.
 */
export const GLOBAL_TOOLS: readonly McpTool[] = [
  listProjectsTool,
  searchHistoryGlobalTool,
  readConversationGlobalTool,
  listSessionsGlobalTool,
  listCardsGlobalTool,
  readCardGlobalTool,
  addCardNoteGlobalTool,
  createCardGlobalTool,
  startSessionGlobalTool,
  listWorktreesGlobalTool,
  scheduleTaskGlobalTool,
  listModelsGlobalTool,
  sendSessionMessageGlobalTool,
  ...INSTRUCTIONS_GLOBAL_TOOLS,
  ...MEMORY_GLOBAL_TOOLS,
  countActiveSessionsGlobalTool,
  interruptSessionTool,
  replySessionTool,
]

/**
 * Les outils que le serveur sert lui-même. Chacun est déclaré dans son domaine avec
 * `defineTool` et ajouté ici ; pour une session, tout autre nom part à l'ancien `.mjs`
 * par le relais. Ordre de portage : ADR 0004.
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
  ...GLOBAL_TOOLS,
]
