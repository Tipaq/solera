import { ArrowUpRight, GitBranch, MoreHorizontal, Play, RotateCcw, SquareKanban, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { ConversationStatus, ProjectDto, ProjectPullRequestDto, PullRequestBadgeState, WorktreeStatusDto } from '@solera/protocol'
import { ConfirmDialog, IconButton, Menu, MenuItem, MenuSeparator, cx } from '@solera/ui'
import type { StatusOf } from '../../lib/card-state'
import { cardPageHref } from '../../lib/card-tree'
import { conversationPath } from '../../lib/conversation-route'
import { useAllConversations } from '../../lib/conversations'
import { newSessionHref } from '../../lib/hrefs'
import { pluralOf, useTranslate, type MessageKey } from '../../lib/i18n'
import { usePortfolioPullRequests } from '../../lib/pull-requests'
import { useCleanWorktree, useWorktreeStatuses } from '../../lib/worktrees'
import { CardGroup } from '../cards/CardRows'
import { ListBar, ListFilter, ListSearch } from '../page/ListBar'

const LIVE: ConversationStatus[] = ['running', 'awaiting_input', 'error']
const rowClass = 'flex min-w-0 items-center gap-3 rounded-lg border border-line bg-canvas py-2 pr-3 pl-3 transition'
const PR_STATE: Record<PullRequestBadgeState, MessageKey> = {
  draft: 'worktreesBrowser.pr.draft',
  checks: 'worktreesBrowser.pr.checks',
  failing: 'worktreesBrowser.pr.failing',
  ready: 'worktreesBrowser.pr.ready',
  merged: 'worktreesBrowser.pr.merged',
}
/** Fusionné ou vide, sans commit que la base n'a pas : supprimer sa branche ne perd rien. */
const isSettled = (tree: WorktreeStatusDto) => (tree.state === 'merged' || tree.state === 'empty') && !tree.unmergedCommits
/** Livré : fusionné. Un arbre neuf, sans premier commit, n'est pas offert au nettoyage (`WorktreeState`). */
const isCleanable = (tree: WorktreeStatusDto) => tree.state === 'merged' && !tree.unmergedCommits

interface Filter {
  key: string
  label: MessageKey
  test: (tree: WorktreeStatusDto) => boolean
  dot?: string
}

/** Les worktrees d'un projet, la PR ouverte de chacun, et leurs filtres rapides. */
function useWorktreeList(project: ProjectDto) {
  const { data: list } = useWorktreeStatuses(project.git !== null ? project.id : undefined)
  const { data: prs } = usePortfolioPullRequests(true)
  const forge = prs?.projects[project.id]
  const pullRequests = forge?.available ? forge.pullRequests : []
  const trees = list?.worktrees ?? []
  const prOf = (tree: WorktreeStatusDto): ProjectPullRequestDto | undefined =>
    tree.branch ? pullRequests.find((entry) => entry.branch === tree.branch && entry.state !== 'merged') : undefined
  const filters: Filter[] = [
    { key: 'dirty', label: 'worktreesBrowser.filter.dirty', test: (tree) => tree.state === 'dirty', dot: 'bg-caution' },
    { key: 'unmerged', label: 'worktreesBrowser.filter.unmerged', test: (tree) => tree.unmergedCommits },
    { key: 'pr', label: 'worktreesBrowser.filter.pr', test: (tree) => Boolean(prOf(tree)) },
    { key: 'clean', label: 'worktreesBrowser.filter.clean', test: isSettled },
  ]
  return { trees, prOf, filters }
}

/**
 * L'onglet Worktrees d'un projet : chercher une branche ou une carte, filtrer par état
 * git, et une ligne par arbre, rangée dans ce qui demande de l'attention d'abord.
 * `closedCards` : les cartes terminées ou abandonnées, dont l'arbre est orphelin de fait.
 */
export function WorktreesBrowser({ project, statusOf, closedCards }: { project: ProjectDto; statusOf: StatusOf; closedCards: ReadonlySet<string> }) {
  const t = useTranslate()
  const [query, setQuery] = useState('')
  const [filterKey, setFilterKey] = useState<string | null>(null)
  const { trees, prOf, filters } = useWorktreeList(project)
  const { data: conversations } = useAllConversations()
  const clean = useCleanWorktree(project.id)
  // L'arbre à nettoyer, tel qu'on l'a vu en le proposant. Gardé ici et non dans sa ligne :
  // un refus rafraîchit la liste, la ligne change de groupe, et son erreur doit rester lisible.
  const [cleaning, setCleaning] = useState<WorktreeStatusDto | null>(null)
  const liveIds = new Set((conversations ?? []).filter((entry) => LIVE.includes(statusOf(entry))).map((entry) => entry.id))
  const filter = filters.find((entry) => entry.key === filterKey) ?? null
  const q = query.trim().toLowerCase().replace(/^#/, '')
  const shown = trees.filter((tree) => (!filter || filter.test(tree)) && (!q || (tree.branch ?? tree.name).toLowerCase().includes(q) || String(tree.card?.number ?? '') === q))
  const groups: { key: string; title: MessageKey; open: boolean; test: (tree: WorktreeStatusDto) => boolean }[] = [
    { key: 'dirty', title: 'worktreesBrowser.group.dirty', open: true, test: (tree) => tree.state === 'dirty' },
    { key: 'unmerged', title: 'worktreesBrowser.group.unmerged', open: true, test: (tree) => tree.state !== 'dirty' && tree.unmergedCommits },
    { key: 'lost', title: 'worktreesBrowser.group.lost', open: true, test: (tree) => tree.state === 'missing' || tree.state === 'unreadable' },
    { key: 'clean', title: 'worktreesBrowser.group.clean', open: false, test: isSettled },
  ]
  return (
    <div className="flex flex-col">
      <ListBar>
        <ListSearch value={query} onChange={setQuery} placeholder={t('worktreesBrowser.search')} />
        <span className="flex flex-wrap gap-1">
          {filters.map((entry) => {
            const count = trees.filter(entry.test).length
            return (
              <ListFilter key={entry.key} active={filterKey === entry.key} onClick={() => setFilterKey(filterKey === entry.key ? null : entry.key)}>
                {entry.dot && count ? <span className={cx('size-1.5 rounded-full', entry.dot)} /> : null}
                {t(entry.label)} <span className="tabular-nums text-ink-faint">{count}</span>
              </ListFilter>
            )
          })}
        </span>
      </ListBar>
      <div className="flex min-w-0 flex-col gap-5 px-3 py-4 md:px-5">
        {shown.length ? (
          <section className="flex flex-col gap-3">
            {groups.map((group) => {
              const list = shown.filter(group.test).sort((a, b) => (b.lastEditAt ?? b.lastCommitAt ?? 0) - (a.lastEditAt ?? a.lastCommitAt ?? 0))
              if (!list.length) return null
              return (
                <CardGroup key={group.key} title={t(group.title)} count={list.length} startOpen={group.open || q !== '' || filter !== null}>
                  {list.map((tree) => (
                    <WorktreeRow key={tree.path} tree={tree} project={project} pr={prOf(tree)} live={tree.conversations.some((link) => liveIds.has(link.id))} closedCard={tree.card ? closedCards.has(tree.card.id) : false} onClean={() => {
                      clean.reset()
                      setCleaning(tree)
                    }} />
                  ))}
                </CardGroup>
              )
            })}
          </section>
        ) : (
          <span className="text-sm text-ink-faint">{t(trees.length ? 'worktreesBrowser.none' : 'worktreesBrowser.empty')}</span>
        )}
      </div>
      <ConfirmDialog
        open={cleaning !== null}
        onOpenChange={(open) => !open && setCleaning(null)}
        title={t('worktreesBrowser.cleanConfirm.title', { name: cleaning?.branch ?? cleaning?.name ?? '' })}
        confirmLabel={t('worktreesBrowser.cleanConfirm.action')}
        tone="critical"
        busy={clean.isPending}
        onConfirm={() => {
          if (!cleaning) return
          // L'état vu ici a pu vieillir : le serveur relit l'arbre et refuse s'il a bougé depuis.
          clean.mutate(
            { path: cleaning.path, deleteBranch: true, stopServices: false, requireStates: [cleaning.state] },
            { onSuccess: () => setCleaning(null) },
          )
        }}
      >
        <p>{t('worktreesBrowser.cleanConfirm.body')}</p>
        {clean.error ? <p className="text-critical">{clean.error.message}</p> : null}
      </ConfirmDialog>
    </div>
  )
}

/** Ce que la ligne dit de l'arbre, dans l'ordre : le non commité, les commits hors base, la PR, le conflit, le retard. */
function useBadges(tree: WorktreeStatusDto, pr: ProjectPullRequestDto | undefined): { text: string; tone: string }[] {
  const t = useTranslate()
  const files = tree.modified + tree.untracked
  const badges: { text: string; tone: string }[] = []
  if (tree.state === 'dirty') badges.push({ text: t(`worktreesBrowser.badge.dirty.${pluralOf(files)}`, { count: files }), tone: 'text-caution' })
  if (tree.unmergedCommits && tree.ahead > 0) {
    const key = pr ? `worktreesBrowser.badge.ahead.${pluralOf(tree.ahead)}` : `worktreesBrowser.badge.aheadNoPr.${pluralOf(tree.ahead)}`
    badges.push({ text: t(key as MessageKey, { count: tree.ahead }), tone: 'text-ink-soft' })
  }
  if (pr) badges.push({ text: t('worktreesBrowser.badge.pr', { number: pr.number, state: t(PR_STATE[pr.state]) }), tone: pr.state === 'failing' ? 'text-critical' : pr.state === 'ready' ? 'text-positive' : 'text-ink-soft' })
  if (tree.conflicts) badges.push({ text: t('worktreesBrowser.badge.conflicts'), tone: 'text-critical' })
  if (tree.behind > 0) badges.push({ text: t(`worktreesBrowser.badge.behind.${pluralOf(tree.behind)}`, { count: tree.behind }), tone: 'text-ink-faint' })
  if (!badges.length) {
    const state: MessageKey = tree.state === 'merged' ? 'worktreesBrowser.state.merged' : tree.state === 'empty' ? 'worktreesBrowser.state.empty' : tree.state === 'missing' ? 'worktreesBrowser.state.missing' : 'worktreesBrowser.state.unreadable'
    badges.push({ text: t(state), tone: 'text-ink-faint' })
  }
  return badges
}

/** Un arbre : sa branche, son état git, sa session active, sa carte et sa PR. Un clic reprend sa dernière session. */
function WorktreeRow({ tree, project, pr, live, closedCard, onClean }: { tree: WorktreeStatusDto; project: ProjectDto; pr: ProjectPullRequestDto | undefined; live: boolean; closedCard: boolean; onClean: () => void }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const badges = useBadges(tree, pr)
  const session = tree.conversations[0]
  const open = () => session && navigate(conversationPath({ id: session.id, projectId: project.id }))
  return (
    <div
      role={session ? 'button' : undefined}
      tabIndex={session ? 0 : undefined}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === 'Enter' && event.target === event.currentTarget) open()
      }}
      className={cx(rowClass, 'group/row', tree.state === 'dirty' && !live && 'border-l-[3px] border-l-caution', session && 'cursor-pointer hover:bg-accent-wash/50')}
    >
      <span className="flex size-5 shrink-0 items-center justify-center text-ink-faint">
        <GitBranch size={14} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-mono text-[13px] text-ink">{tree.branch ?? tree.name}</span>
        <span className="flex min-w-0 flex-wrap items-center text-xs">
          {badges.map((badge, index) => (
            <span key={badge.text} className={badge.tone}>
              {index ? <span className="mx-1.5 text-ink-faint">·</span> : null}
              {badge.text}
            </span>
          ))}
        </span>
      </span>
      {live ? <span className="shrink-0 text-xs text-accent">{t('worktreesBrowser.live')}</span> : null}
      {tree.card ? (
        <Link to={cardPageHref(project.id, tree.card.number)} onClick={(event) => event.stopPropagation()} className="shrink-0 text-xs text-ink-faint tabular-nums hover:text-ink hover:underline">
          {t(closedCard ? 'worktreesBrowser.cardClosed' : 'worktreesBrowser.card', { number: tree.card.number })}
        </Link>
      ) : (
        <span className="shrink-0 text-xs text-ink-faint">{t('worktreesBrowser.noCard')}</span>
      )}
      {pr ? (
        <a
          href={pr.url}
          target="_blank"
          rel="noreferrer"
          onClick={(event) => event.stopPropagation()}
          title={t('worktreesBrowser.openPr')}
          aria-label={t('worktreesBrowser.openPr')}
          className="flex size-6 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-surface-high hover:text-ink"
        >
          <ArrowUpRight size={13} />
        </a>
      ) : (
        <span className="size-6 shrink-0" />
      )}
      <WorktreeRowMenu tree={tree} project={project} prUrl={pr?.url} onClean={onClean} />
    </div>
  )
}

/** Le ⋯ d'un worktree : y reprendre, y lancer, aller à sa carte ou sa PR, le nettoyer s'il est livré. */
function WorktreeRowMenu({ tree, project, prUrl, onClean }: { tree: WorktreeStatusDto; project: ProjectDto; prUrl?: string; onClean: () => void }) {
  const t = useTranslate()
  const navigate = useNavigate()
  const session = tree.conversations[0]
  const name = tree.branch ?? tree.name
  const card = tree.card
  // Un arbre neuf créé hors de Solera, sans session ni carte ni PR : rien à proposer, pas de ⋯ vide.
  // Le bouton reste en place, invisible, pour que la colonne de la carte ne bouge pas d'une ligne à l'autre.
  if (!session && !tree.id && !card && !prUrl && !isCleanable(tree)) {
    return (
      <span aria-hidden className="invisible -mr-1 shrink-0">
        <IconButton label="" size="sm" disabled tabIndex={-1}>
          <MoreHorizontal size={14} />
        </IconButton>
      </span>
    )
  }
  return (
    <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} className="-mr-1 shrink-0">
      <Menu
        trigger={
          <IconButton label={t('worktreesBrowser.menu', { name })} size="sm" className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100">
            <MoreHorizontal size={14} />
          </IconButton>
        }
      >
        {session ? (
          <MenuItem icon={<RotateCcw size={14} />} onSelect={() => navigate(conversationPath({ id: session.id, projectId: project.id }))}>{t('worktreesBrowser.resume')}</MenuItem>
        ) : null}
        {tree.id ? (
          <MenuItem icon={<Play size={14} />} onSelect={() => navigate(newSessionHref(project.id, { worktree: tree.id, ...(card ? { card: card.id } : {}) }))}>
            {t('worktreesBrowser.newSession')}
          </MenuItem>
        ) : null}
        {card ? (
          <MenuItem icon={<SquareKanban size={14} />} onSelect={() => navigate(cardPageHref(project.id, card.number))}>{t('worktreesBrowser.openCard', { number: card.number })}</MenuItem>
        ) : null}
        {prUrl ? (
          <MenuItem icon={<ArrowUpRight size={14} />} onSelect={() => window.open(prUrl, '_blank', 'noreferrer')}>{t('worktreesBrowser.openPr')}</MenuItem>
        ) : null}
        {/* Seul un arbre livré se nettoie d'ici : son travail est déjà dans la base. */}
        {isCleanable(tree) ? (
          <>
            <MenuSeparator />
            <MenuItem
              icon={<Trash2 size={14} />}
              tone="critical"
              onSelect={onClean}
            >
              {t('worktreesBrowser.clean')}
            </MenuItem>
          </>
        ) : null}
      </Menu>
    </span>
  )
}
