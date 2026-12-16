/**
 * `register_action`, `list_actions` et `schedule_task` ne sont plus des outils de session
 * (#786) : `manage_actions` les reprend. Les suites qui éprouvent le service parlent encore
 * leur langue ; cet adaptateur les passe par le seul outil qui reste et rend le texte du
 * changement, sans le préfixe de numérotation.
 */

interface ToolClient {
  call(name: string, args: object): Promise<{ content: { type: string; text: string }[]; isError?: boolean }>
}

const LEGACY: Record<string, (args: Record<string, unknown>) => object> = {
  list_actions: () => ({ type: 'list' }),
  register_action: ({ remove, ...fields }) => (remove === true ? { type: 'remove', ...fields } : { type: 'command', ...fields }),
  schedule_task: (args) => ({ type: 'agent', ...args }),
}

/** Le changement `manage_actions` d'un ancien geste d'action, ou null pour tout autre outil. */
export function manageActionsChange(name: string, args: object): object | null {
  return LEGACY[name]?.(args as Record<string, unknown>) ?? null
}

export function throughManageActions(client: ToolClient): ToolClient['call'] {
  return async (name, args) => {
    const change = LEGACY[name]
    if (!change) return client.call(name, args)
    const result = await client.call('manage_actions', { changes: [change(args as Record<string, unknown>)] })
    return {
      ...result,
      content: result.content.map((part) => ({ ...part, text: part.text.replace(/^1\. [a-z]+ : /, '') })),
    }
  }
}
