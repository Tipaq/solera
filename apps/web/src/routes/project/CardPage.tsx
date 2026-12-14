import { Check, ChevronRight, MoreHorizontal, PanelRightClose, PanelRightOpen, Trash2, X } from 'lucide-react'
import { Fragment, useId, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import type { WorktreeStatusDto } from '@solera/protocol'
import { ConfirmDialog, EmptyLine, IconButton, Menu, MenuItem, cx } from '@solera/ui'
import { HeaderBand } from '../../components/HeaderBand'
import { Markdown } from '../../components/chat/Markdown'
import { CardInfos, CardStateChip, type TreeOf } from '../../components/cards/CardInfos'
import { CardNotes } from '../../components/cards/CardNotes'
import { CardSessions, type SessionUsage } from '../../components/cards/CardSessions'
import { CardSteps } from '../../components/cards/CardSteps'
import { ancestorsOf, cardNodeHref, type CardNode } from '../../lib/card-tree'
import { useCardNotes, useDeleteCard, useMoveCard, useUpdateCard } from '../../lib/cards'
import { useAllConversations } from '../../lib/conversations'
import { formatDuration, formatTokens } from '../../lib/format'
import { useTranslate } from '../../lib/i18n'
import { createStoredStore } from '../../lib/storage'
import { useCardTree, type CardTree } from '../../lib/use-card-tree'
import { useMediaQuery } from '../../lib/viewport'
import { usePortfolioWorktreeStatuses } from '../../lib/worktrees'

/**
 * Le panneau Infos, ouvert ou replié, retenu d'une carte à l'autre. `null` tant qu'on n'y
 * a pas touché : ouvert sur grand écran, fermé sous `md`, où il prendrait toute la place.
 */
const infosOpen = createStoredStore<boolean | null>({
  key: 'solera.cardPage.infos',
  read: (raw) => (raw === '1' ? true : raw === '0' ? false : null),
  write: (open) => (open === null ? null : open ? '1' : '0'),
})

/**
 * La page d'une carte (`/cartes/:id/:n`, #352) : l'en-tête, ses sessions, ses étapes en
 * graphe, sa description, ses notes, et le panneau Infos à droite. Une seule mise en
 * page, carte seule ou carte mère.
 */
export function CardPage() {
  const t = useTranslate()
  const { projectId, number } = useParams()
  // Une carte abandonnée n'est dans aucun arbre ; sa propre page la montre quand même.
  const tree = useCardTree({ showDone: true, keep: projectId ? { projectId, number: Number(number) } : null })
  const { data: conversations } = useAllConversations()
  const usage: SessionUsage = useMemo(
    () => new Map((conversations ?? []).map((entry) => [entry.id, { tokens: entry.inputTokens + entry.outputTokens, createdAt: entry.createdAt, updatedAt: entry.updatedAt }])),
    [conversations],
  )
  const { data: treeStatuses } = usePortfolioWorktreeStatuses()
  const treeOf: TreeOf = useMemo(() => {
    const map = new Map<string, WorktreeStatusDto>()
    for (const list of Object.values(treeStatuses?.projects ?? {})) {
      for (const entry of list.worktrees) {
        if (!entry.card) continue
        const known = map.get(entry.card.id)
        if (!known || (entry.lastEditAt ?? entry.lastCommitAt ?? 0) > (known.lastEditAt ?? known.lastCommitAt ?? 0)) map.set(entry.card.id, entry)
      }
    }
    return map
  }, [treeStatuses])
  const node = useMemo(
    () => [...tree.index.byKey.values()].find((entry) => entry.project.id === projectId && entry.card?.number === Number(number)) ?? null,
    [tree.index, projectId, number],
  )
  if (!node) {
    // Rien tant que les cartes se chargent ; ensuite, elle n'existe pas (abandonnée, supprimée, autre projet).
    return tree.isPending ? null : <EmptyLine className="px-6 py-6">{t('cardPage.notFound')}</EmptyLine>
  }
  return <CardPageView key={node.key} node={node} tree={tree} usage={usage} treeOf={treeOf} />
}

/** Jetons cumulés et durée d'un sous-arbre, en une phrase : l'info-bulle d'une étape. */
function useUsageText(usage: SessionUsage) {
  const t = useTranslate()
  return (node: CardNode): string => {
    let tokens = 0
    let first = Infinity
    let last = 0
    for (const session of node.sessions) {
      const entry = usage.get(session.id)
      if (!entry) continue
      tokens += entry.tokens
      first = Math.min(first, entry.createdAt)
      last = Math.max(last, entry.updatedAt)
    }
    return tokens
      ? t('cardPage.usage', { tokens: formatTokens(tokens, { style: 'compact' }), span: formatDuration(last - first, 'coarse', t) })
      : t('cardPage.usage.none')
  }
}

export function CardPageView({ node, tree, usage, treeOf }: { node: CardNode; tree: CardTree; usage: SessionUsage; treeOf: TreeOf }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const card = node.card!
  // Une mutation chacun : l'échec du titre ne se perd pas derrière un envoi de la description.
  const updateTitle = useUpdateCard(node.project.id)
  const updateBody = useUpdateCard(node.project.id)
  const move = useMoveCard()
  const remove = useDeleteCard(node.project.id)
  const { data: notes } = useCardNotes(card.id)
  const usageText = useUsageText(usage)
  // Sous `md`, le panneau passe par-dessus la page plutôt que de l'écraser.
  const wide = useMediaQuery('(min-width: 48rem)')
  const showInfos = infosOpen.use() ?? wide
  const toggleInfos = () => infosOpen.set(!showInfos)
  // Édition en place, sans mode : chaque chose s'édite d'un clic et s'enregistre en sortant.
  const [titleDraft, setTitleDraft] = useState<string | null>(null)
  const [bodyDraft, setBodyDraft] = useState<string | null>(null)
  // Un envoi qui échoue rouvre le champ avec ce qui avait été saisi, et le dit.
  const [titleFailed, setTitleFailed] = useState(false)
  const [bodyFailed, setBodyFailed] = useState(false)
  const titleErrorId = useId()
  const bodyErrorId = useId()
  const [deleting, setDeleting] = useState(false)
  const trail = ancestorsOf(node.key, tree.index.parentOf)
  const parent = trail[trail.length - 1]

  const saveTitle = () => {
    if (titleDraft === null) return
    const draft = titleDraft
    const value = draft.trim()
    setTitleDraft(null)
    setTitleFailed(false)
    if (!value || value === card.title) return
    updateTitle.mutate({ id: card.id, title: value }, {
      // Rouvert entre-temps, le champ garde la saisie en cours : l'échec ne l'écrase pas.
      onError: () => {
        setTitleDraft((current) => current ?? draft)
        setTitleFailed(true)
      },
    })
  }
  const cancelTitle = () => {
    setTitleDraft(null)
    setTitleFailed(false)
  }
  const saveBody = () => {
    if (bodyDraft === null) return
    const draft = bodyDraft
    const description = draft.trimEnd() ? `${draft.trimEnd()}\n` : ''
    setBodyDraft(null)
    setBodyFailed(false)
    if (description.trim() === card.description.trim()) return
    updateBody.mutate({ id: card.id, description }, {
      onError: () => {
        setBodyDraft((current) => current ?? draft)
        setBodyFailed(true)
      },
    })
  }
  const cancelBody = () => {
    setBodyDraft(null)
    setBodyFailed(false)
  }
  // Le temps de l'envoi, la page montre déjà ce qui part plutôt que l'ancienne valeur.
  const shownTitle = updateTitle.isPending && updateTitle.variables?.title !== undefined ? updateTitle.variables.title : node.title
  const shownDescription = updateBody.isPending && updateBody.variables?.description !== undefined ? updateBody.variables.description : card.description

  /*
    Pas de flèche retour : on arrive ici presque toujours par la colonne. Au-dessus du
    titre, comme dans l'en-tête d'une conversation, le projet puis les cartes parentes :
    chacun ramène à sa page.
  */
  const breadcrumb = (
    <span className="flex min-w-0 items-center gap-1 text-xs text-ink-soft">
      {trail.map((step, index) => (
        <Fragment key={step.key}>
          {index > 0 ? <ChevronRight size={11} className="shrink-0 text-ink-faint" aria-hidden /> : null}
          <Link to={cardNodeHref(step)} className={cx('truncate rounded-sm hover:text-ink hover:underline', index === 0 ? 'shrink-0' : 'min-w-0')}>
            {step.card ? <><span className="text-ink-faint tabular-nums">#{step.card.number}</span> {step.title}</> : step.project.name}
          </Link>
        </Fragment>
      ))}
    </span>
  )
  const titleView = titleDraft !== null ? (
    <input
      // Rouvert par un échec pendant qu'on écrit la description, il ne lui prend pas le focus.
      autoFocus={bodyDraft === null}
      aria-label={t('cardPage.title.label')}
      aria-invalid={titleFailed || undefined}
      aria-describedby={titleFailed ? titleErrorId : undefined}
      value={titleDraft}
      onChange={(event) => setTitleDraft(event.target.value)}
      onBlur={saveTitle}
      onKeyDown={(event) => {
        if (event.key === 'Enter') saveTitle()
        if (event.key === 'Escape') cancelTitle()
      }}
      className={cx('min-w-0 flex-1 rounded border bg-canvas px-1.5 py-0.5 font-semibold text-ink outline-none', titleFailed ? 'border-critical/60' : 'border-accent/50')}
    />
  ) : (
    <button type="button" title={t('cardPage.title.rename')} onClick={() => setTitleDraft(shownTitle)} className="flex min-w-0 cursor-text items-center gap-2 rounded px-0.5 text-left hover:bg-accent-wash/50">
      <span className="truncate">{shownTitle}</span>
      <span className="font-normal text-ink-faint">#{card.number}</span>
    </button>
  )
  // La vérification de la carte, quand elle t'attend : « Valider » la passe en terminé.
  const reviewAsk = node.asks.find((item) => item.kind === 'light' && item.tone === 'review-card' && item.number === card.number)
  const reviewAction = reviewAsk ? (
    <button
      type="button"
      title={t('cardPage.validate.title')}
      onClick={() => move.mutate({ id: card.id, projectId: node.project.id, column: 'done' })}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-caution/40 bg-caution/10 px-1.5 py-px text-[11px] font-medium text-caution transition hover:bg-caution/20"
    >
      <Check size={11} />
      {t('cardPage.validate')}
    </button>
  ) : null
  const actions = (
    <span className="flex shrink-0 items-center gap-1">
      {/* Toujours à la même place, ouvert ou replié : seule l'icône change. */}
      <IconButton label={t(showInfos ? 'cardPage.infos.close' : 'cardPage.infos.open')} size="sm" onClick={toggleInfos}>{showInfos ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}</IconButton>
      <Menu trigger={<IconButton label={t('cardPage.more')} size="sm"><MoreHorizontal size={15} /></IconButton>}>
        <MenuItem icon={<Trash2 size={14} />} tone="critical" onSelect={() => setDeleting(true)}>{t('cardPage.delete')}</MenuItem>
      </Menu>
    </span>
  )

  const description = shownDescription.trim()
  const descriptionView = bodyDraft !== null ? (
    <div className="flex flex-col gap-1">
      <textarea
        autoFocus={titleDraft === null}
        aria-label={t('cardPage.description.title')}
        aria-invalid={bodyFailed || undefined}
        aria-describedby={bodyFailed ? bodyErrorId : undefined}
        value={bodyDraft}
        onChange={(event) => setBodyDraft(event.target.value)}
        onBlur={saveBody}
        onKeyDown={(event) => {
          if (event.key === 'Escape') cancelBody()
        }}
        rows={Math.max(8, bodyDraft.split('\n').length + 2)}
        className={cx('w-full resize-y rounded-lg border bg-canvas px-3 py-2 font-mono text-[13px] leading-relaxed text-ink outline-none', bodyFailed ? 'border-critical/60' : 'border-accent/50')}
      />
      {bodyFailed
        ? <span id={bodyErrorId} role="alert" className="text-xs text-critical">{t('cardPage.saveFailed.retry')}</span>
        : <span className="text-xs text-ink-faint">{t('cardPage.description.hint')}</span>}
    </div>
  ) : (
    <div
      role="button"
      tabIndex={0}
      title={t('cardPage.description.edit')}
      onClick={(event) => {
        // Un lien de la description s'ouvre ; ailleurs, le clic ouvre l'édition.
        if ((event.target as HTMLElement).closest('a')) return
        setBodyDraft(description)
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget) setBodyDraft(description)
      }}
      className="-mx-2 cursor-text rounded-lg px-2 py-1 hover:bg-accent-wash/40"
    >
      {description ? (
        <div className="text-sm text-ink-soft [&_h1]:mt-5 [&_h1]:text-[13px] [&_h1]:font-semibold [&_h1]:text-ink [&_h2]:mt-5 [&_h2]:text-[13px] [&_h2]:font-semibold [&_h2]:text-ink [&_h3]:mt-4 [&_h3]:text-[13px] [&_h3]:font-semibold [&_h3]:text-ink-soft">
          <Markdown text={shownDescription} />
        </div>
      ) : <span className="text-sm text-ink-faint">{t('cardPage.description.empty')}</span>}
    </div>
  )

  /*
    Infos s'ouvre comme le panneau latéral d'une conversation : une colonne à droite sur
    toute la hauteur, avec sa propre bande en haut (alignée sur l'en-tête de la page) et
    son défilement à elle ; la page garde le sien.
  */
  const panel = showInfos ? (
    <aside aria-label={t('cardPage.infos.title')} className={cx('flex shrink-0 flex-col border-l border-line md:w-96', wide ? 'bg-surface/50' : 'absolute inset-0 z-20 bg-canvas')}>
      <HeaderBand zone="panel">
        <span className="flex-1 pl-2 text-sm font-medium text-ink">{t('cardPage.infos.title')}</span>
        <IconButton label={t('cardPage.infos.closePanel')} size="sm" onClick={toggleInfos}><X size={15} /></IconButton>
      </HeaderBand>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pt-4 pb-24">
        <CardInfos node={node} usage={usage} treeOf={treeOf} />
      </div>
    </aside>
  ) : null

  return (
    <div className="relative flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        <div className="flex flex-col">
          <HeaderBand gutter="place">
            <div className="flex min-w-0 flex-1 flex-col">
              {breadcrumb}
              <h1 className="flex min-w-0 items-center gap-2 text-sm font-medium">{titleView}{titleFailed ? <span id={titleErrorId} role="alert" className="shrink-0 text-xs font-normal text-critical">{t('cardPage.saveFailed')}</span> : null}<CardStateChip node={node} />{reviewAction}</h1>
            </div>
            {actions}
          </HeaderBand>
        </div>
        <div className="flex min-w-0 flex-col px-4 pt-5 pb-24 md:px-6 [&>*+*]:mt-10">
          <CardSessions node={node} index={tree.index} statusOf={tree.statusOf} usage={usage} />
          <CardSteps node={node} index={tree.index} statusOf={tree.statusOf} usageOf={usageText} />
          <section className="flex min-w-0 flex-col gap-2">
            <h2 className="text-base font-semibold text-ink">{t('cardPage.description.title')}</h2>
            {descriptionView}
          </section>
          <CardNotes notes={notes ?? []} />
        </div>
      </div>
      {panel}
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={t('cardPage.delete.title', { number: card.number })}
        confirmLabel={t('cardPage.delete')}
        tone="critical"
        busy={remove.isPending}
        onConfirm={() =>
          remove.mutate(card.id, {
            onSuccess: () => {
              setDeleting(false)
              navigate(parent ? cardNodeHref(parent) : '/cartes')
            },
          })
        }
      >
        <p>{t(node.children.length ? 'cardPage.delete.bodyWithSteps' : 'cardPage.delete.body', { title: node.title })}</p>
      </ConfirmDialog>
    </div>
  )
}
