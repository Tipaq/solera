import { Ban, CalendarDays, Check, ChevronDown, CircleDot, CircleHelp, Copy, ListTree, MessageSquare, MoreHorizontal, Pencil, Play, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { CARD_CLOSED_COLUMNS, CARD_COLUMNS, parentCloseProposed, parseSubtasks, type CardDto, type ProjectDto } from '@solera/protocol'
import { useLiveConversations } from '../../lib/activity'
import { sheetSessions } from '../../lib/card-sheet'
import { clarifyingThread, latestSession, useCardSaving, useDeleteCard, useToggleSubtask, useTriageCard, useUpdateCard } from '../../lib/cards'
import { useCardDraft } from '../../lib/card-drafts'
import { conversationPath } from '../../lib/conversation-route'
import { newSessionHref } from '../../lib/hrefs'
import { useAllConversations } from '../../lib/conversations'
import { buildInbox } from '../../lib/inbox'
import { useSessionRequests } from '../../lib/session-requests'
import { useCurrentUser } from '../../lib/session'
import { formatDay } from '../../lib/format'
import { translate, useTranslate } from '../../lib/i18n'
import { Markdown } from '../chat/Markdown'
import { AskInbox } from '../inbox/AskInbox'
import { Badge, Banner, Button, IconButton, Menu, MenuItem, MenuLabel, MenuSeparator, cx } from '@solera/ui'
import { CardAttachments } from './CardAttachments'
import { CardBlocks } from './CardBlocks'
import { CardEditor } from './CardEditor'
import { CardIssueComments, CardIssueLink } from './CardIssue'
import { CardChooser } from './CardChooser'
import { CardMilestone } from './CardMilestone'
import { CardMilestoneFlag } from './CardMilestoneFlag'
import { CardChildren, CardDue, CardParent } from './CardMeta'
import { CardProgress } from './CardProgress'
import { PromoteSubtask } from './PromoteSubtask'
import { CardDuplicateOf, CardRelated } from './CardRelations'
import { CardThread } from './CardThread'
import { ColumnDot } from './ColumnDot'
import { columnLabel, columnTone } from './columns'
import { CardLabel } from '../cards/CardLabel'

/**
 * La fiche d'une carte, où qu'on la lise : le tableau, les autres pages, le panneau
 * d'une session. `CardSheet` la pose dans le tiroir commun ou en pile ; c'est la seule
 * fiche (#343, après la fiche de lecture de #199 et l'éditeur du tableau de #180). Le
 * panneau Projet garde un résumé à plat de la carte de la session (`CurrentCard`), qui
 * mène ici.
 *
 * Elle se lit d'un seul tenant, sans onglets — propriétés, énoncé, puis le fil — parce
 * que les notes et les sessions cachées derrière un onglet étaient précisément ce qu'on
 * venait chercher (`docs/audits/2026-10-17-onglet-projet`, maquettes F2 et F3). Une
 * session qui attend se répond en tête de l'énoncé, sans quitter la fiche.
 *
 * Sa mise en page suit **sa** largeur et non celle de la fenêtre : le même composant vit
 * dans un tiroir de 48 rem et dans un panneau accolé de 22. Au-delà de 42 rem les
 * propriétés passent dans une colonne à droite ; en deçà elles se rangent après
 * l'énoncé et avant le fil — à l'étroit, c'est ce qu'il y a à faire qu'on cherche
 * d'abord, et les propriétés le repoussaient sous la ligne de flottaison.
 *
 * Les actions sont dans la tête : la colonne, reprendre, lancer une session, et le reste
 * dans « ⋯ ». Le titre et l'énoncé se modifient en cliquant dessus.
 */
export function CardDetail({
  card,
  projectId,
  onSelectCard,
  onDeleted,
  lead,
  close,
  currentConversationId,
  afterSubtasks,
}: {
  card: CardDto
  projectId: string
  onSelectCard: (number: number) => void
  /**
   * Appelé une fois la carte supprimée, quand celui qui l'affiche doit la quitter.
   * Absent pour la carte d'une session : c'est la conversation, relue, qui la perd.
   */
  onDeleted?: () => void
  /** Ce qui précède le numéro dans la tête — un retour, dans le panneau. */
  lead?: ReactNode
  /** Ce qui ferme la fiche, en bout de tête. */
  close?: ReactNode
  /**
   * La session depuis laquelle on lit la carte. On ne la propose pas de la reprendre,
   * on y est déjà, et le fil la désigne au lieu d'en faire un lien.
   */
  currentConversationId?: string
  /** Ce qui se lit juste après l'énoncé : le plan de l'agent, côté session. */
  afterSubtasks?: ReactNode
}) {
  const t = useTranslate()
  const navigate = useNavigate()
  const updateCard = useUpdateCard(projectId)
  const deleteCard = useDeleteCard(projectId)
  const triage = useTriageCard(projectId)
  const isParent = card.children.length > 0
  const closed = CARD_CLOSED_COLUMNS.includes(card.column)
  const accepted = card.acceptedAt !== null
  const toggleSubtask = useToggleSubtask(projectId, card.id)
  const saving = useCardSaving(card.id)
  const latest = latestSession(card)
  const resumable = latest && latest.id !== currentConversationId ? latest : undefined

  const { data: user } = useCurrentUser()
  const { draft, setDraft, acknowledge } = useCardDraft(user?.id ?? '', card.id)
  const title = draft?.title ?? card.title
  const description = draft?.description ?? card.description
  const [editing, setEditing] = useState(false)
  const editVisible = editing || draft !== null

  const dirty = title !== card.title || description !== card.description
  // Après un rechargement pendant la requête, le serveur peut déjà avoir reçu
  // le texte. Ne pas laisser ce brouillon masquer ses futures mises à jour.
  useEffect(() => {
    if (draft && !dirty) acknowledge(draft)
  }, [draft, dirty, acknowledge])

  const save = () => {
    if (!title.trim() || !dirty || saving) return
    if (!draft) return
    // La promesse continue même si la fiche est fermée pendant l'enregistrement.
    void updateCard.mutateAsync({ id: card.id, title: title.trim(), description })
      .then(() => { acknowledge(draft); setEditing(false) })
      .catch(() => { /* L'erreur est affichée et le brouillon reste intact. */ })
  }

  /**
   * Cocher une case réécrit la description, et c'est le seul endroit de ce chantier où
   * du texte de l'utilisateur peut se perdre. Deux garde-fous, et ils sont volontaires :
   *
   * - tant qu'un brouillon est ouvert, les cases ne se cochent pas. La description
   *   affichée n'est alors plus celle qui est en base, et cocher écrirait par-dessus
   *   une saisie en cours ou réécrirait la ligne d'un texte que le serveur ne connaît
   *   pas encore ;
   * - le clic n'envoie que le rang de la case et ce qu'elle dit, jamais la description
   *   entière : une autre session peut l'avoir changée entre l'affichage et le clic, et
   *   le serveur refuse plutôt que de cocher une ligne que personne n'a visée.
   */
  const subtasks = parseSubtasks(card.description)
  const checkSubtask = editVisible
    ? undefined
    : (index: number, checked: boolean) => {
        const task = subtasks[index]
        if (!task || toggleSubtask.isPending) return
        toggleSubtask.mutate({ index, checked, label: task.label })
      }
  // La sous-tâche dont on ouvre la promotion en carte (#71), par son rang. Sur une carte
  // close, rien à promouvoir : la sœur naîtrait d'un travail déclaré fini.
  const [promoting, setPromoting] = useState<number | null>(null)
  const promoted = promoting === null ? undefined : subtasks[promoting]
  const promoteSubtask = checkSubtask && !closed ? setPromoting : undefined

  const remove = () => {
    if (!confirm(translate('board.card.remove.confirm', { number: card.number }))) return
    deleteCard.mutate(card.id, { onSuccess: onDeleted })
  }

  return (
    <div
      className="@container flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && editVisible) {
          event.preventDefault()
          save()
        }
      }}
    >
      <header className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line px-3 py-2 @min-[42rem]:px-5">
        {lead}
        <span className="text-xs font-medium tabular-nums text-ink-faint">#{card.number}</span>
        <Menu align="start" trigger={
          <button type="button" disabled={saving} aria-label={t('board.card.changeColumn', { column: columnLabel(card.column) })}
            className="flex min-h-11 items-center gap-1 rounded-md px-1 text-ink-faint hover:bg-surface-high md:min-h-9 pointer-coarse:min-h-11">
            <Badge tone={columnTone(card.column)}>{columnLabel(card.column)}</Badge>
            <ChevronDown size={14} />
          </button>
        }>
          {/* Une parente ne se range pas : sa colonne suit ses enfants. Il ne reste qu'à
              la fermer, ce qui est un verdict, ou à la rouvrir, ce qui lui rend la
              colonne que ses enfants disent. */}
          {isParent ? (
            <>
              <MenuLabel>{t('board.card.parent.derived')}</MenuLabel>
              {closed ? (
                <MenuItem icon={<span aria-hidden><ColumnDot column="in_progress" /></span>}
                  onSelect={() => updateCard.mutate({ id: card.id, column: 'todo' })}>
                  {t('board.card.parent.reopen')}
                </MenuItem>
              ) : null}
              {CARD_CLOSED_COLUMNS.map((column) => (
                <MenuItem key={column} icon={<span aria-hidden><ColumnDot column={column} /></span>} disabled={column === card.column}
                  onSelect={() => updateCard.mutate({ id: card.id, column })}>
                  {columnLabel(column)}
                </MenuItem>
              ))}
            </>
          ) : CARD_COLUMNS.map((column) => (
            <MenuItem key={column} icon={<span aria-hidden><ColumnDot column={column} /></span>} disabled={column === card.column}
              onSelect={() => updateCard.mutate({ id: card.id, column })}>
              {columnLabel(column)}
            </MenuItem>
          ))}
        </Menu>
        {card.column === 'todo' && !accepted ? <Badge tone="accent">{t('board.card.new.badge')}</Badge> : null}
        {card.column === 'todo' && accepted && card.toClarifySince !== null ? (
          <Badge tone="caution">{t('board.card.toClarify')}</Badge>
        ) : null}
        <div className="flex-1" />
        {resumable ? (
          <Button size="sm" variant="secondary" icon={<Play size={14} />} onClick={() => navigate(conversationPath({ id: resumable.id, projectId }))}>
            {t('card.detail.resume')}
          </Button>
        ) : null}
        <Button size="sm" disabled={dirty || saving || !accepted}
          title={!accepted ? t('board.card.triage.launch') : dirty ? t('board.editor.saveBeforeLaunch') : t('board.card.launch')}
          icon={<Plus size={14} />} onClick={() => navigate(newSessionHref(projectId, { card: card.id }))}>
          {t('card.detail.session')}
        </Button>
        <Menu trigger={
          <IconButton label={t('card.detail.more')} size="sm"><MoreHorizontal size={15} /></IconButton>
        }>
          <MenuItem icon={<Pencil size={14} />} onSelect={() => setEditing(true)}>{t('board.card.edit')}</MenuItem>
          {!closed && card.toClarifySince === null ? (
            <MenuItem icon={<CircleHelp size={14} />} onSelect={() => updateCard.mutate({ id: card.id, toClarify: true })}>
              {t('board.card.toClarify.mark')}
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MenuItem icon={<Trash2 size={14} />} tone="critical" disabled={deleteCard.isPending} onSelect={remove}>
            {t('board.card.remove')}
          </MenuItem>
        </Menu>
        {close}
      </header>

      <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        <div
          className={cx(
            'grid gap-x-6 px-4 py-4 @min-[42rem]:px-6 @min-[42rem]:py-5',
            "[grid-template-areas:'title'_'desc'_'props'_'thread']",
            '@min-[42rem]:grid-cols-[minmax(0,1fr)_minmax(0,18rem)] @min-[42rem]:grid-rows-[auto_auto_1fr]',
            "@min-[42rem]:[grid-template-areas:'title_props'_'desc_props'_'thread_props']",
          )}
        >
          {editVisible ? (
            <div className="flex min-w-0 flex-col gap-3 [grid-area:title]">
              <CardEditor title={title} description={description} onChange={setDraft} />
              <div className="flex flex-wrap items-center gap-2">
                <p className="min-w-0 flex-1 text-xs text-ink-faint" role="status">{t(dirty ? 'board.card.draft' : 'board.editor.saved')}</p>
                <Button size="sm" variant="ghost" disabled={saving} onClick={() => { setDraft(null); setEditing(false) }}>{t('board.card.cancel')}</Button>
                <Button size="sm" disabled={!dirty || !title.trim() || saving} onClick={save}>{t(saving ? 'board.card.saving' : 'board.card.save')}</Button>
              </div>
              {/* Dit en clair pourquoi « Session » est grisé dans la tête : l'infobulle du
                  bouton ne s'affiche ni au doigt ni à un bouton désactivé. */}
              {dirty ? <p className="text-xs text-ink-faint">{t('board.editor.saveBeforeLaunch')}</p> : null}
              {updateCard.isError ? <p role="alert" className="text-sm text-critical">{t('board.card.saveError')}</p> : null}
            </div>
          ) : (
            <h2 className="[grid-area:title] mb-3 min-w-0 break-words text-lg leading-snug font-semibold tracking-tight text-ink">
              <button type="button" onClick={() => setEditing(true)} title={t('board.card.edit')}
                className="cursor-text rounded-sm text-left outline-offset-2 hover:text-ink-soft">
                {card.title}
              </button>
            </h2>
          )}

          <aside
            aria-label={t('card.detail.properties')}
            className="flex min-w-0 flex-col gap-4 [grid-area:props] @max-[42rem]:mb-5 @max-[42rem]:border-y @max-[42rem]:border-line @max-[42rem]:py-4 @min-[42rem]:self-start @min-[42rem]:border-l @min-[42rem]:border-line @min-[42rem]:pl-5"
          >
            <dl className="flex flex-col gap-0.5">
              <Property icon={<ListTree size={13} />} label={t('card.detail.parent')}>
                <CardParent card={card} projectId={projectId} onSelectCard={onSelectCard} />
              </Property>
              <Property icon={<CalendarDays size={13} />} label={t('board.card.due')}>
                <CardDue card={card} projectId={projectId} />
              </Property>
              <Property icon={<Copy size={13} />} label={t('board.card.duplicateOf')}>
                <CardDuplicateOf card={card} projectId={projectId} onSelectCard={onSelectCard} />
              </Property>
              {card.issue ? (
                <Property icon={<CircleDot size={13} />} label={t('board.card.issue')}>
                  <CardIssueLink issue={card.issue} />
                </Property>
              ) : null}
            </dl>
            {/* PROTOTYPE JETABLE (#352) : plus de jalon à part. */}
            {false ? <CardMilestoneFlag card={card} projectId={projectId} /> : null}
            <CardChildren card={card} projectId={projectId} onSelectCard={onSelectCard} />
            <CardBlocks card={card} projectId={projectId} onSelectCard={onSelectCard} />
            <CardRelated card={card} projectId={projectId} onSelectCard={onSelectCard} />
            <CardLinkList title={t('board.card.references')} links={card.references} onSelect={onSelectCard} />
            <CardLinkList title={t('board.card.referencedBy')} links={card.referencedBy} onSelect={onSelectCard} />
            <CardAttachments key={card.id} cardId={card.id} projectId={projectId} />
            <p className="text-meta text-ink-faint">
              {t('card.detail.author', {
                name: card.createdByName,
                date: formatDay(card.createdAt),
              })}
            </p>
          </aside>

          <div className="flex min-w-0 flex-col gap-5 pb-5 [grid-area:desc]">
            <CardAwaiting card={card} projectId={projectId} />
            <CardStateBanners card={card} projectId={projectId} accepted={accepted} triage={triage} updateCard={updateCard}
              currentConversationId={currentConversationId} />
            {/* Une parente se lance comme un jalon (#72) : ses enfants partent en sessions. */}
            {isParent && accepted ? <CardMilestone card={card} projectId={projectId} onSelectCard={onSelectCard} /> : null}
            {editVisible ? null : (
              <div className="flex flex-col gap-2">
                {card.description ? (
                  <div className="min-w-0 break-words text-sm leading-relaxed text-ink-soft">
                    <Markdown text={card.description} onToggleTask={checkSubtask} onPromoteTask={promoteSubtask} />
                  </div>
                ) : (
                  <button type="button" onClick={() => setEditing(true)} className="py-2 text-left text-sm text-ink-faint hover:text-accent">
                    {t('board.editor.addDescription')}
                  </button>
                )}
                {promoted && promoteSubtask ? (
                  <PromoteSubtask key={promoted.index} card={card} projectId={projectId} subtask={promoted} onClose={() => setPromoting(null)} />
                ) : null}
                <CardProgress subtasks={subtasks} />
                {toggleSubtask.isError ? <p role="alert" className="text-sm text-critical">{t('board.card.subtasks.error')}</p> : null}
              </div>
            )}
            {afterSubtasks}
          </div>

          <div className="flex min-w-0 flex-col gap-5 [grid-area:thread]">
            <CardIssueComments card={card} />
            <CardThread projectId={projectId} card={card} currentConversationId={currentConversationId} />
            {deleteCard.isError ? <p role="alert" className="text-sm text-critical">{t('board.files.error')}</p> : null}
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Ce que la carte attend d'une personne, avant l'énoncé : un tri si elle vient de
 * l'extérieur, des réponses si elle est à préciser, une clôture si tous ses enfants sont
 * fermés. Chacun avec son geste, sur place : le chercher dans un menu, c'est le rater.
 */
function CardStateBanners({
  card,
  projectId,
  accepted,
  triage,
  updateCard,
  currentConversationId,
}: {
  card: CardDto
  projectId: string
  accepted: boolean
  triage: ReturnType<typeof useTriageCard>
  updateCard: ReturnType<typeof useUpdateCard>
  currentConversationId?: string
}) {
  const t = useTranslate()
  const navigate = useNavigate()
  const busy = triage.isPending || updateCard.isPending
  // Lu depuis le fil même, le lien y ramènerait : on y est déjà.
  const thread = clarifyingThread(card)
  const openThread = thread && thread.id !== currentConversationId ? thread : undefined
  return (
    <>
      {!accepted && card.column === 'todo' ? (
        <div className="flex flex-col gap-2">
          <Banner tone="info">{t('board.card.triage.body')}</Banner>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" icon={<Check size={14} />} disabled={busy}
              onClick={() => triage.mutate({ id: card.id, action: 'accept' })}>
              {t('board.card.triage.accept')}
            </Button>
            <CardChooser
              projectId={projectId}
              label={t('board.card.triage.attach')}
              excludeIds={[card.id, ...card.children.map((child) => child.id)]}
              onPick={(picked) => triage.mutate({ id: card.id, action: 'accept', parentId: picked.id })}
              trigger={
                <Button size="sm" variant="secondary" icon={<ListTree size={14} />} disabled={busy}>
                  {t('board.card.triage.attach')}
                </Button>
              }
            />
            <Button size="sm" variant="ghost" icon={<X size={14} />} disabled={busy}
              onClick={() => triage.mutate({ id: card.id, action: 'refuse' })}>
              {t('board.card.triage.refuse')}
            </Button>
          </div>
          {triage.isError ? <p role="alert" className="text-sm text-critical">{t('board.card.saveError')}</p> : null}
        </div>
      ) : null}
      {card.toClarifySince !== null && card.column === 'todo' ? (
        <div className="flex flex-col gap-2">
          <Banner tone="caution">{t('board.card.toClarify.body')}</Banner>
          <div className="flex flex-wrap items-center gap-1.5">
            {openThread ? (
              <Button size="sm" icon={<MessageSquare size={14} />}
                onClick={() => navigate(conversationPath({ id: openThread.id, projectId }))}>
                {t('board.card.toClarify.openThread')}
              </Button>
            ) : null}
            <Button size="sm" variant="secondary" icon={<Check size={14} />} disabled={busy}
              onClick={() => updateCard.mutate({ id: card.id, toClarify: false })}>
              {t('board.card.toClarify.clear')}
            </Button>
          </div>
        </div>
      ) : null}
      {/* Un doublon encore ouvert : l'abandonner est proposé ici et nulle part ailleurs,
          parce que le lien, un agent le pose seul, et que clore reste un clic. */}
      {card.duplicateOf && !CARD_CLOSED_COLUMNS.includes(card.column) ? (
        <div className="flex flex-col gap-2">
          <Banner tone="caution">
            {t('board.card.duplicateOf.body', { number: card.duplicateOf.number, title: card.duplicateOf.title })}
          </Banner>
          <div>
            <Button size="sm" variant="secondary" icon={<Ban size={14} />} disabled={busy}
              onClick={() => updateCard.mutate({ id: card.id, column: 'abandoned' })}>
              {t('board.card.duplicateOf.abandon')}
            </Button>
          </div>
        </div>
      ) : null}
      {parentCloseProposed(card) ? (
        <div className="flex flex-col gap-2">
          <Banner tone="positive">{t('board.card.parent.closeProposed')}</Banner>
          <div>
            <Button size="sm" icon={<Check size={14} />} disabled={busy}
              onClick={() => updateCard.mutate({ id: card.id, column: 'done' })}>
              {t('board.card.parent.close')}
            </Button>
          </div>
        </div>
      ) : null}
    </>
  )
}

const NO_PROJECTS: ReadonlyMap<string, Pick<ProjectDto, 'id' | 'name'>> = new Map()

/**
 * Les sessions de la carte qui attendent une réponse, et leur demande, pour y répondre
 * sans quitter la fiche (FCH-4) : c'est là qu'un clic sur une carte qui t'attend mène
 * (`cardDestination`). Rien quand aucune n'attend.
 */
function CardAwaiting({ card, projectId }: { card: CardDto; projectId: string }) {
  const sessions = useMemo(() => sheetSessions(card), [card])
  /* L'état vivant : celui du socket, pas celui du chargement des cartes. Les sessions de
     la carte et elles seules : une session archivée qui attend encore ne répond pas ici. */
  const { data: all } = useAllConversations()
  const mine = useMemo(
    () => (all ?? []).filter((entry) => sessions.some((session) => session.id === entry.id)),
    [all, sessions],
  )
  const live = useLiveConversations(mine)
  const requests = useSessionRequests(projectId, live)
  const inbox = useMemo(
    () =>
      buildInbox({ live, requests, projects: NO_PROJECTS, prefixProject: false }).filter(
        (item) => item.kind === 'session' && item.tone === 'awaiting',
      ),
    [live, requests],
  )
  return inbox.length ? <AskInbox items={inbox} bare /> : null
}

/** Une ligne du tableau des propriétés : le nom à gauche, la valeur réglable à droite. */
function Property({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center gap-2">
      <dt className="flex w-24 shrink-0 items-center gap-1.5 text-meta text-ink-faint">
        <span aria-hidden>{icon}</span>{label}
      </dt>
      <dd className="min-w-0 flex-1">{children}</dd>
    </div>
  )
}

export function CardLinkList({
  title,
  links,
  onSelect,
}: {
  title: string
  links: CardDto['references']
  onSelect: (number: number) => void
}) {
  if (links.length === 0) return null
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-xs font-medium tracking-wide text-ink-faint uppercase">{title}</h3>
      <ul className="flex flex-col gap-0.5">
        {links.map((link) => (
          <li key={link.id}>
            <button
              type="button"
              onClick={() => onSelect(link.number)}
              className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm text-ink-soft hover:bg-surface-high hover:text-ink"
            >
              <CardLabel number={link.number} title={link.title} className="flex-1" />
              <ColumnDot column={link.column} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
