import { ArrowLeft, ArrowRight, BookOpen, Container, ExternalLink, Globe, Loader, MonitorPlay, RotateCw, X } from 'lucide-react'
import { memo, Component, useEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { sanitizeReaderTree, type ReaderElement } from '@solera/protocol'
import { Banner, Button, PanelToolbar, cx, panelGestureClass, panelToolClass } from '@solera/ui'
import { useTranslate, type MessageKey } from '../../lib/i18n'
import {
  closeWeb,
  containerPortOf,
  navigateWeb,
  normalizeAddress,
  setWebMode,
  stepWeb,
  useForwardedPorts,
  type PortsSource,
  useWebPage,
  useWebPane,
} from '../../lib/web-pane'
import { iconToolClass, toolbarFieldClass } from '../toolbar/OneLineToolbar'
import { ImageLightbox } from './ImageView'
import { queryKeys } from '../../lib/query-keys'

const MODE_LABELS = { reader: 'web.mode.reader', live: 'web.mode.live' } as const satisfies Record<string, MessageKey>

/**
 * La vue *Web* : une page ouverte depuis le fil, sans quitter Solera.
 *
 * *Lecture* montre le texte que le serveur a extrait, dans la typographie du fil, et
 * ses liens restent dans la vue. *Direct* montre la vraie page dans un cadre, quand le
 * site l'accepte ; sinon la vue le dit et propose la lecture ou le navigateur, plutôt
 * qu'un cadre vide dont on ne saurait pas pourquoi il l'est.
 */
export const WebPane = memo(function WebPane({ scope, ports: portsFrom = null }: {
  scope: string
  /**
   * La session tourne dans un conteneur : un port qu'elle cite est le sien (#141). Celui
   * du projet, ou le sien pour une session confinée (#145).
   */
  ports?: PortsSource | null
}) {
  const t = useTranslate()
  const client = useQueryClient()
  const pane = useWebPane(scope)
  const cited = pane ? (pane.history[pane.index] ?? null) : null
  const ports = useForwardedPorts(portsFrom, cited !== null)
  // L'adresse que l'agent cite reste dans la barre ; le cadre va où l'hôte la sert.
  const forwarded = cited && portsFrom ? containerPortOf(cited, ports.data) : null
  const served = forwarded?.served ?? null
  const url = served ?? cited
  const page = useWebPage(url, pane?.mode ?? 'reader')
  const [address, setAddress] = useState(url ?? '')
  const [viewing, setViewing] = useState<{ src: string; name: string } | null>(null)
  const [frameKey, setFrameKey] = useState(0)

  // La barre suit la page ouverte, et l'adresse finale une fois les redirections suivies.
  useEffect(() => {
    setAddress(served ? (cited ?? '') : (page.data?.url ?? url ?? ''))
  }, [url, cited, served, page.data?.url])

  if (!pane || !url) return null

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const next = normalizeAddress(address)
    if (next) navigateWeb(scope, next)
  }

  const reload = () => {
    if (pane.mode === 'live') setFrameKey((key) => key + 1)
    void client.invalidateQueries({ queryKey: queryKeys.webPage.ofUrl(url) })
  }

  /** Un lien de la page lue reste dans la vue ; avec une touche, il part au navigateur. */
  const onReaderClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement
    const image = target instanceof HTMLImageElement ? target : null
    const link = target.closest('a')
    if (image && !link) {
      setViewing({ src: image.currentSrc || image.src, name: image.alt || image.src.split('/').pop() || '' })
      return
    }
    if (!link?.href || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    if (!/^https?:/.test(link.href)) return
    event.preventDefault()
    navigateWeb(scope, link.href)
  }

  // Une page servie en https ne peut pas encadrer une adresse en http : le navigateur
  // la bloque sans rien dire. C'est le cas d'un aperçu local vu depuis le téléphone.
  const mixed = window.location.protocol === 'https:' && url.startsWith('http:')
  const refused = page.data?.embeddable === false
  const data = page.data
  // En *Direct*, le serveur n'a lu que les en-têtes : c'est le type qui dit si la
  // lecture a une chance.
  const readable = /html/.test(data?.contentType ?? '')
  // Une adresse de Solera elle-même : le cadre la refuserait de toute façon, mais sans
  // `allow-same-origin`, rien n'y toucherait la session même si ce refus manquait.
  const sameOrigin = new URL(url).origin === window.location.origin
  const next = pane.mode === 'reader' ? 'live' : 'reader'
  const modeLabel = t('web.mode.switch', { mode: t(MODE_LABELS[pane.mode]), next: t(MODE_LABELS[next]) })

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* La barre d'adresse est la ligne d'outils commune : l'adresse y tient la place du
          titre, au format de la recherche ; les gestes à la hauteur des autres outils. */}
      <PanelToolbar>
        <Gesture label={t('web.back')} disabled={pane.index === 0} onClick={() => stepWeb(scope, -1)}>
          <ArrowLeft size={15} />
        </Gesture>
        <span className="hidden @min-[24rem]:flex">
          <Gesture label={t('web.forward')} disabled={pane.index >= pane.history.length - 1} onClick={() => stepWeb(scope, 1)}>
            <ArrowRight size={15} />
          </Gesture>
        </span>
        <Gesture label={t('web.reload')} onClick={reload}>
          {page.isFetching ? <Loader size={14} className="animate-spin" /> : <RotateCw size={14} />}
        </Gesture>
        <form onSubmit={submit} className="min-w-0 flex-1">
          <label className={cx(toolbarFieldClass(), 'transition-colors')}>
            <Globe size={14} className="shrink-0" />
            <input
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              onFocus={(event) => event.currentTarget.select()}
              aria-label={t('web.address')}
              spellCheck={false}
              className="min-w-0 flex-1 bg-transparent font-mono text-xs text-ink outline-none"
            />
          </label>
        </form>
        {/* Lecture / Direct : un seul bouton qui bascule ; l'icône et le libellé disent le
            mode affiché, le nom accessible ajoute celui où l'on passe. */}
        <button
          type="button"
          onClick={() => setWebMode(scope, next)}
          className={panelToolClass()}
          title={modeLabel}
          aria-label={modeLabel}
        >
          {pane.mode === 'reader' ? <BookOpen size={14} /> : <MonitorPlay size={14} />}
          <span className="hidden @min-[30rem]:inline">{t(MODE_LABELS[pane.mode])}</span>
        </button>
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          title={t('web.external')}
          aria-label={t('web.external')}
          className={cx(panelGestureClass, 'shrink-0', iconToolClass)}
        >
          <ExternalLink size={14} />
        </a>
        <Gesture label={t('web.close')} onClick={() => closeWeb(scope)}>
          <X size={15} />
        </Gesture>
      </PanelToolbar>

      {forwarded ? (
        <p className="flex shrink-0 items-center gap-1.5 border-b border-line px-3 py-2 text-xs text-ink-soft">
          <Container size={11} />
          {forwarded.port.error
            ? t(`web.port.error.${forwarded.port.error.code}`, {
                port: forwarded.port.containerPort,
                detail: forwarded.port.error.detail,
              })
            : t(forwarded.port.remapped ? 'web.port.remapped' : 'web.port.served', {
                port: forwarded.port.containerPort,
                address: `localhost:${forwarded.port.hostPort}`,
              })}
        </p>
      ) : null}

      {pane.mode === 'live' ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {mixed || refused ? (
            <div className="flex flex-col gap-2 p-2">
              <Banner tone="caution">{t(mixed ? 'web.live.mixed' : 'web.live.refused')}</Banner>
              <div className="flex items-center gap-3">
                {readable ? (
                  <Button size="sm" onClick={() => setWebMode(scope, 'reader')}>{t('web.mode.reader')}</Button>
                ) : null}
                <a href={url} target="_blank" rel="noopener noreferrer" className="text-sm text-accent underline">
                  {t('web.external')}
                </a>
              </div>
            </div>
          ) : null}
          {/* Pas de cadre quand il serait refusé : le navigateur n'y montrerait que sa
              page d'erreur, sous un bandeau qui dit déjà pourquoi. */}
          {mixed || refused ? null : (
          <iframe
            key={`${url}-${frameKey}`}
            src={url}
            title={data?.title ?? url}
            // Les jetons valent pour toutes les navigations du cadre, pas seulement pour
            // l'adresse demandée. Un site tiers garde son origine : ses scripts n'ont
            // aucun accès à la session. Il pourrait rediriger le cadre vers Solera, qui
            // y aurait alors `allow-same-origin` : c'est Solera qui le refuse, en
            // n'acceptant aucun cadre (`frame-guard.ts`). Retirer le jeton pour une
            // adresse de Solera n'est qu'un second rempart.
            sandbox={sameOrigin
              ? 'allow-scripts allow-forms allow-popups'
              : 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox'}
            referrerPolicy="no-referrer"
            className="min-h-0 w-full flex-1 border-0 bg-white"
          />
          )}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto pb-safe">
          {page.isPending ? (
            <p className="flex items-center gap-1.5 px-4 py-3 text-xs text-ink-faint">
              <Loader size={11} className="animate-spin" />
              {t('web.loading')}
            </p>
          ) : null}
          {page.error ? (
            <div className="flex flex-col gap-2 p-3">
              <Banner>{page.error instanceof Error ? page.error.message : t('web.error')}</Banner>
              <div className="flex items-center gap-3">
                <Button size="sm" onClick={() => setWebMode(scope, 'live')}>{t('web.mode.live')}</Button>
                <a href={url} target="_blank" rel="noopener noreferrer" className="text-sm text-accent underline">
                  {t('web.external')}
                </a>
              </div>
            </div>
          ) : null}
          {data && data.html === null ? (
            <div className="flex flex-col gap-2 p-3">
              <Banner tone="caution">{t('web.reader.notText', { type: data.contentType || '?' })}</Banner>
              <div>
                <Button size="sm" onClick={() => setWebMode(scope, 'live')}>{t('web.mode.live')}</Button>
              </div>
            </div>
          ) : null}
          {data?.html ? (
            <article className="mx-auto max-w-[44rem] px-5 py-4">
              <header className="mb-4 flex flex-col gap-1 border-b border-line pb-3">
                <p className="flex items-center gap-1.5 text-xs text-ink-faint">
                  <Globe size={11} />
                  {[data.siteName ?? new URL(data.url).hostname, data.byline].filter(Boolean).join(' · ')}
                </p>
                <h1 className="text-lg font-semibold text-ink">{data.title}</h1>
              </header>
              <ReaderBoundary key={data.url} fallback={<Banner>{t('web.error')}</Banner>}>
                <ReaderContent html={data.html} base={data.url} onClick={onReaderClick} />
              </ReaderBoundary>
            </article>
          ) : null}
        </div>
      )}

      {viewing ? <ImageLightbox src={viewing.src} name={viewing.name} onOpenChange={(open) => { if (!open) setViewing(null) }} /> : null}
    </div>
  )
})

/** Un geste de la ligne d'adresse, à la hauteur des autres outils (`Button size="sm"`). */
function Gesture({ label, disabled, onClick, children }: {
  label: string
  disabled?: boolean
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className={cx(panelGestureClass, 'shrink-0', iconToolClass)}
    >
      {children}
    </button>
  )
}

/**
 * Le texte lu, inséré nœud par nœud.
 *
 * Déjà nettoyé par le serveur, il l'est de nouveau ici sur l'arbre que *ce* navigateur
 * a analysé, et ce sont ces nœuds qui entrent dans la page : aucune chaîne n'est
 * réanalysée, donc aucun écart entre deux analyseurs ne peut y faire renaître une
 * balise. Un document de `DOMParser` est inerte : rien n'y charge ni ne s'y exécute
 * avant le nettoyage. Voir `sanitizeReaderTree`.
 */
function ReaderContent({ html, base, onClick }: {
  html: string
  base: string
  onClick: (event: MouseEvent<HTMLDivElement>) => void
}) {
  const container = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const { body } = new DOMParser().parseFromString(html, 'text/html')
    sanitizeReaderTree(body as unknown as ReaderElement, base)
    // Une copie de la liste d'abord : adopter un nœud le retire de `body`, dont la
    // liste vivante se décalerait sous l'itération.
    const nodes = Array.from(body.childNodes)
    container.current?.replaceChildren(...nodes.map((node) => document.adoptNode(node)))
  }, [html, base])

  return <div ref={container} className="sg-reading sg-markdown sg-web-reader" onClick={onClick} />
}

/**
 * Une page que le nettoyage n'a pas su traiter ne montre rien, et le dit.
 *
 * Le nettoyage tourne dans un effet : sans cette limite, une erreur y démonterait toute
 * l'interface jusqu'au rechargement. Ce qui lève n'est jamais inséré, l'échec est donc
 * fermé ; il doit seulement rester dans la vue.
 */
class ReaderBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children
  }
}
