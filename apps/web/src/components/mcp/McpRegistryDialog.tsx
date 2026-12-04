import { Suspense, lazy } from 'react'
import { PlugZap } from 'lucide-react'
import { Dialog, DialogBody } from '@solera/ui'
import { useTranslate } from '../../lib/i18n'
import { setMcpRegistryOpen, useMcpRegistryOpen } from '../../lib/mcp-registry'

/** Chargé à l'ouverture (#128) : le contenu n'est rendu que modale ouverte. */
const McpRegistry = lazy(() => import('./McpRegistry').then((m) => ({ default: m.McpRegistry })))

/**
 * Le registre des serveurs MCP, en modale.
 *
 * C'est le seul endroit où l'on **écrit** une commande, une variable ou une adresse.
 * La liste du « + » du composer, elle, ne fait que lire et allumer : elle répond à
 * « avec quels outils cet agent travaille », pas à « comment ce serveur se lance ».
 *
 * Montée par la coque et non par le composer : elle s'ouvre depuis un menu, et un
 * dialogue rendu dans un menu disparaît avec lui au moment même où on le demande.
 */
export function McpRegistryDialog() {
  const t = useTranslate()
  const open = useMcpRegistryOpen()

  return (
    <Dialog
      open={open}
      onOpenChange={setMcpRegistryOpen}
      title={
        <span className="flex items-center gap-2">
          <PlugZap size={16} className="shrink-0 text-ink-faint" />
          {/* « Gérer les serveurs MCP » et non « Serveurs MCP » : la vue du « + » porte déjà
              ce nom, et deux surfaces homonymes à l'écran en même temps ne se distinguent ni à
              l'œil ni à un lecteur d'écran. */}
          {t('mcp.registry.title')}
        </span>
      }
      width="content"
    >
      <DialogBody>
        <Suspense fallback={null}>
          <McpRegistry />
        </Suspense>
      </DialogBody>
    </Dialog>
  )
}
