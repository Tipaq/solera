import { Banner, InlineLoading } from '@solera/ui'
import { svgDataUrl } from '../../lib/artifact-render'
import { useTranslate } from '../../lib/i18n'
import { useMermaidSvg } from '../../lib/mermaid'
import { CodeBlock } from './CodeBlock'

/** Un diagramme Mermaid rendu en image ; si le source est invalide, il reste lisible en code. */
export function MermaidDiagram({ code, name }: { code: string; name: string }) {
  const t = useTranslate()
  const svg = useMermaidSvg(code)
  if (svg.error) {
    return (
      <div className="flex flex-col gap-2">
        <Banner>{t('artifact.mermaidFailed')}</Banner>
        <CodeBlock language="mermaid" code={code} />
      </div>
    )
  }
  if (!svg.data) return <InlineLoading className="p-3">{t('artifact.loading')}</InlineLoading>
  return <img src={svgDataUrl(svg.data)} alt={name} className="m-auto max-h-full max-w-full object-contain" />
}
