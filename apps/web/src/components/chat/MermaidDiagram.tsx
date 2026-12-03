import { useQuery } from '@tanstack/react-query'
import { Banner } from '@solera/ui'
import { svgDataUrl } from '../../lib/artifact-render'
import { useTranslate } from '../../lib/i18n'
import { renderMermaid } from '../../lib/mermaid'
import { CodeBlock } from './CodeBlock'
import { queryKeys } from '../../lib/query-keys'

/** Un diagramme Mermaid rendu en image ; si le source est invalide, il reste lisible en code. */
export function MermaidDiagram({ code, name }: { code: string; name: string }) {
  const t = useTranslate()
  const svg = useQuery({
    queryKey: queryKeys.mermaid(code),
    queryFn: () => renderMermaid(code),
    staleTime: Infinity,
    retry: false,
  })
  if (svg.error) {
    return (
      <div className="flex flex-col gap-2">
        <Banner>{t('artifact.mermaidFailed')}</Banner>
        <CodeBlock language="mermaid" code={code} />
      </div>
    )
  }
  if (!svg.data) return <p className="p-3 text-xs text-ink-faint">{t('artifact.loading')}</p>
  return <img src={svgDataUrl(svg.data)} alt={name} className="m-auto max-h-full max-w-full object-contain" />
}
