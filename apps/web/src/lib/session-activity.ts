import type { SessionActivity } from '@solera/protocol'
import { translate } from './i18n'
import { toolKind } from './tool-kinds'
import { toolOrigin } from './tool-presentation'

/**
 * Ce qu'une session fait en ce moment, en une ligne : `Edit · task-tree.ts`,
 * `Bash · pnpm check:affected`, `Grep · « statusBus »`, `Agent · Explore « parentId »` en
 * français, les guillemets venant du catalogue (#452, gabarit du prototype #352). Un outil
 * MCP se lit sous son seul nom, sans son serveur. Sans cible, l'outil seul.
 */
export function activityLine(activity: SessionActivity): string {
  const tool = toolOrigin(activity.tool).name
  const target = activityTarget(activity)
  return target ? translate('sessionActivity.line', { tool, target }) : tool
}

function activityTarget(activity: SessionActivity): string | null {
  const kind = toolKind(activity.tool)
  if (kind === 'agent') {
    const quoted = activity.target ? translate('sessionActivity.quoted', { text: activity.target }) : null
    return [activity.agentType, quoted].filter(Boolean).join(' ') || null
  }
  if (!activity.target) return null
  return kind === 'search' ? translate('sessionActivity.quoted', { text: activity.target }) : activity.target
}
