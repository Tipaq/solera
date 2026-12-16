import { ACTION_TOOLS, listActionsTool, registerActionTool } from '../actions/mcp-tools.js'
import { shareArtifactTool } from '../artifacts/mcp-tools.js'
import { CARD_TOOLS, asLegacy, createCardGlobalTool } from '../cards/mcp-tools.js'
import { addCardNoteGlobalTool, addCardNoteTool } from '../cards/note-mcp-tools.js'
import { CARD_READ_TOOLS, listCardsGlobalTool, readCardGlobalTool } from '../cards/read-mcp-tools.js'
import { FILING_TOOLS } from '../conversations/filing-mcp-tools.js'
import { readConversationGlobalTool, readConversationTool } from '../conversations/read-conversation.js'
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
  startSessionGlobalTool,
} from '../sessions/mcp-tools.js'
import { PEER_TOOLS, sendSessionMessageGlobalTool } from '../sessions/peer-mcp-tools.js'
import { listSessionsGlobalTool, SESSION_READ_TOOLS } from '../sessions/read-mcp-tools.js'
import { WORKTREE_TOOLS } from '../worktrees/mcp-tools.js'
import type { McpTool } from './tools.js'

/**
 * Ce que sert un jeton d'API de portée `mcp` (`docs/mcp.md`), dans l'ordre de sa liste :
 * `list_projects` d'abord, les gestes sur une session à la fin.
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
  scheduleTaskGlobalTool,
  listModelsGlobalTool,
  sendSessionMessageGlobalTool,
  ...INSTRUCTIONS_GLOBAL_TOOLS,
  ...MEMORY_GLOBAL_TOOLS,
  interruptSessionTool,
  replySessionTool,
]

/**
 * Les outils MCP de Solera. Chacun est déclaré dans son domaine avec `defineTool` et
 * ajouté ici, dans l'ordre où `tools/list` les annonce.
 */
export const MCP_TOOLS: readonly McpTool[] = [
  ...SESSION_TOOLS,
  ...REVIEW_TOOLS,
  requestDecisionTool,
  ...FILING_TOOLS,
  ...WORKTREE_TOOLS,
  ...ACTION_TOOLS,
  // Remplacés par `manage_actions` (#771), toujours appelables pour les clients qui migrent.
  asLegacy(registerActionTool),
  asLegacy(listActionsTool),
  asLegacy(scheduleTaskTool),
  ...CARD_TOOLS,
  setProjectImageTool,
  shareArtifactTool,
  ...INSTRUCTIONS_TOOLS,
  ...MEMORY_TOOLS,
  ...PEER_TOOLS,
  asLegacy(addCardNoteTool),
  ...CONVERSATION_READ_TOOLS,
  readConversationTool,
  ...SESSION_READ_TOOLS,
  ...CARD_READ_TOOLS,
  ...DESIGN_SYSTEM_TOOLS,
  ...GLOBAL_TOOLS,
]
