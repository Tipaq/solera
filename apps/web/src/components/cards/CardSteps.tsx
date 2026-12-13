import { Check, Link2, MoreHorizontal, Pause, Play, Plus, Square, Unlink } from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { MAX_CARD_RUN_CONCURRENCY, type CardDto } from '@solera/protocol'
import { Button, ConfirmDialog, IconButton, Menu, MenuItem, MenuSeparator, Popover, cx } from '@solera/ui'
import { PickerDialog } from '../PickerDialog'
import { api } from '../../lib/api'
import type { StatusOf } from '../../lib/card-state'
import { cardNodeHref, type CardNode, type TreeIndex } from '../../lib/card-tree'
import { useCreateCard, useMoveCard } from '../../lib/cards'
import { useTranslate } from '../../lib/i18n'
import { useLaunchMilestone, useMilestonePlan, useMilestoneRun, useUpdateMilestone } from '../../lib/milestones'
import { queryKeys } from '../../lib/query-keys'
import { ActionLink, edgeOf, useCardStatus } from './card-status'
import { WaveGraph } from './WaveGraph'

/*
 * Les étapes d'une carte (#352) : chaque étape est une sous-carte, un nœud du graphe de
 * vagues. On en ajoute sans choisir leur nature ; au lancement, la session de la carte
 * traite elle-même les petites et donne aux autres leur propre session.
 */

export function CardSteps({
  node,
  index,
  statusOf,
  usageOf,
}: {
  node: CardNode
  index: TreeIndex
  statusOf: StatusOf
  /** Le coût d'une étape, en info-bulle de son nœud. */
  usageOf: (node: CardNode) => string
}) {
  const t = useTranslate()
  const navigate = useNavigate()
  const card = node.card!
  const create = useCreateCard(node.project.id)
  const statusLine = useCardStatus(index, statusOf)
  const [adding, setAdding] = useState<string | null>(null)
  // L'échec d'un lien posé ou retiré depuis le ⋯ d'une étape : le menu est déjà fermé.
  const [linkError, setLinkError] = useState<string | null>(null)
  const stepsTotal = node.children.length
  const stepsDone = node.children.filter((child) => child.state === 'done').length
  const childCards = node.children.flatMap((child) => (child.card ? [child.card] : []))
  const byCardId = new Map(node.children.map((child) => [child.card!.id, child]))
  const add = () => {
    const value = adding?.trim()
    if (!value) return setAdding(null)
    create.mutate({ title: value, parentId: card.id, column: 'todo' })
    setAdding('')
  }

  const graph = (
    <WaveGraph
      projectId={node.project.id}
      cards={childCards}
      concurrency={3}
      launchedAt={null}
      statusOf={statusOf}
      nodeHeight={100}
      renderNode={(child, view) => {
        const entry = byCardId.get(child.id)
        if (!entry) return null
        const status = statusLine(entry)
        return (
          <div
            role="button"
            tabIndex={0}
            style={view.style}
            title={`#${child.number} · ${usageOf(entry)}`}
            onMouseEnter={() => view.onHover(child.id)}
            onMouseLeave={() => view.onHover(null)}
            onFocus={() => view.onHover(child.id)}
            onBlur={() => view.onHover(null)}
            onClick={() => navigate(cardNodeHref(entry))}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && event.target === event.currentTarget) navigate(cardNodeHref(entry))
            }}
            className={cx(
              'group/node flex cursor-pointer flex-col justify-between gap-1 overflow-hidden rounded-lg border border-line bg-canvas px-2.5 py-2 transition hover:bg-accent-wash/50',
              edgeOf(entry, statusOf),
              entry.state === 'done' && 'bg-surface/50 opacity-60',
              view.lit && 'ring-2 ring-accent/40',
              view.dimmed && 'opacity-30',
            )}
          >
            <span className="flex items-start gap-1">
              <span className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-snug font-medium text-ink">{entry.title}</span>
              <span className="-mt-1 -mr-1.5"><StepMenu projectId={node.project.id} child={child} siblings={childCards} onError={setLinkError} /></span>
            </span>
            {/* L'état sur toute la largeur et sur deux lignes ; le geste en icône à droite. */}
            <span className="flex min-w-0 items-end gap-2 text-xs leading-snug">
              <span className={cx('line-clamp-2 min-w-0 flex-1', status.tone)} title={status.title}>{status.text}</span>
              <ActionLink action={status.action} tone={status.tone} iconOnly />
            </span>
          </div>
        )
      }}
    />
  )

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h2 className="flex flex-1 items-center gap-2 text-base font-semibold text-ink">
          {t('cardPage.steps.title')} {stepsTotal ? <span className="font-normal text-ink-faint tabular-nums">{stepsDone}/{stepsTotal}</span> : null}
          {stepsTotal ? <span className="h-1.5 w-24 overflow-hidden rounded-full bg-surface-high"><span className="block h-full rounded-full bg-accent" style={{ width: `${(stepsDone / stepsTotal) * 100}%` }} /></span> : null}
        </h2>
        {/* Ajouter et lancer, côte à côte en haut de la section. */}
        {adding === null ? <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setAdding('')}>{t('cardPage.steps.add')}</Button> : null}
        {stepsTotal ? <StepsRun projectId={node.project.id} card={card} /> : null}
      </div>
      <p className="-mt-1 text-xs text-ink-faint">{t('cardPage.steps.hint')}</p>
      {adding !== null ? (
        <div className="flex h-10 w-full max-w-2xl items-center gap-2 rounded-lg border border-accent/50 bg-canvas pr-3 pl-3 text-sm">
          <Plus size={14} className="shrink-0 text-ink-faint" />
          <input
            autoFocus
            value={adding}
            placeholder={t('cardPage.steps.placeholder')}
            onChange={(event) => setAdding(event.target.value)}
            onBlur={() => !adding.trim() && setAdding(null)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') add()
              if (event.key === 'Escape') setAdding(null)
            }}
            className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-ink-faint"
          />
          <span className="shrink-0 text-xs text-ink-faint">{t('cardPage.steps.addHint')}</span>
        </div>
      ) : null}
      {linkError ? <p role="alert" className="text-xs text-critical">{linkError}</p> : null}
      {stepsTotal ? graph : null}
    </section>
  )
}

/**
 * Lancer les étapes : le pilotage du serveur lance les sous-cartes prêtes, dans la limite
 * de N à la fois, chacune dans sa session et son worktree, puis les suivantes à mesure que
 * leurs bloqueurs se ferment. En marche, le même endroit montre où il en est.
 */
export function StepsRun({ projectId, card }: { projectId: string; card: CardDto }) {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const [concurrency, setConcurrency] = useState(2)
  const [stopping, setStopping] = useState(false)
  const { data: run } = useMilestoneRun(card.id, true)
  const { data: plan } = useMilestonePlan(card.id, open)
  const launch = useLaunchMilestone(projectId, card.id)
  const update = useUpdateMilestone(card.id)
  const live = run && (run.state === 'running' || run.state === 'paused')

  if (live) {
    const running = run.state === 'running'
    return (
      <span className="flex items-center gap-1.5 text-xs">
        <span className={cx('inline-flex items-center gap-1.5 rounded-full px-2 py-0.5', running ? 'bg-accent-wash text-accent' : 'bg-surface-high text-ink-soft')}>
          <span className={cx('size-1.5 rounded-full', running ? 'animate-pulse bg-accent' : 'bg-ink-faint')} />
          {t(running ? 'cardPage.run.running' : 'cardPage.run.paused', { busy: run.busy, concurrency: run.concurrency })}
        </span>
        <IconButton label={t('cardPage.run.less')} size="sm" disabled={run.concurrency <= 1} onClick={() => update.mutate({ concurrency: run.concurrency - 1 })}><span className="text-sm">−</span></IconButton>
        <IconButton label={t('cardPage.run.more')} size="sm" disabled={run.concurrency >= MAX_CARD_RUN_CONCURRENCY} onClick={() => update.mutate({ concurrency: run.concurrency + 1 })}><Plus size={13} /></IconButton>
        <IconButton label={t(running ? 'cardPage.run.pause' : 'cardPage.run.resume')} size="sm" onClick={() => update.mutate({ state: running ? 'paused' : 'running' })}>{running ? <Pause size={13} /> : <Play size={13} />}</IconButton>
        <IconButton label={t('cardPage.run.stop')} size="sm" onClick={() => setStopping(true)}><Square size={12} /></IconButton>
        <ConfirmDialog
          open={stopping}
          onOpenChange={setStopping}
          title={t('cardPage.run.stopTitle')}
          confirmLabel={t('cardPage.run.stop')}
          tone="critical"
          busy={update.isPending}
          onConfirm={() => update.mutate({ state: 'stopped' }, { onSuccess: () => setStopping(false) })}
        >
          <p>{t('cardPage.run.stopConfirm')}</p>
        </ConfirmDialog>
      </span>
    )
  }

  const count = (status: string) => plan?.cards.filter((entry) => entry.status === status).length ?? 0
  const ready = count('ready')
  const waiting = count('waiting')
  const excluded = count('excluded')
  const running = count('running')
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      label={t('cardPage.run.label')}
      className="w-80 p-4"
      trigger={<Button size="sm" variant="ghost" icon={<Play size={14} />}>{t(run ? 'cardPage.run.relaunch' : 'cardPage.run.launch')}</Button>}
    >
      <div className="flex flex-col gap-3 text-sm">
        <p className="text-ink-soft">{t(run ? 'cardPage.run.explainAgain' : 'cardPage.run.explain')}</p>
        {plan ? (
          <ul className="flex flex-col gap-0.5 text-xs text-ink-soft">
            <li><span className="font-medium text-ink tabular-nums">{ready}</span> {t(ready > 1 ? 'cardPage.run.ready.other' : 'cardPage.run.ready.one')}</li>
            <li><span className="font-medium text-ink tabular-nums">{waiting}</span> {t('cardPage.run.waiting')}</li>
            {excluded ? <li><span className="font-medium text-ink tabular-nums">{excluded}</span> {t(excluded > 1 ? 'cardPage.run.excluded.other' : 'cardPage.run.excluded.one')}</li> : null}
            {running ? <li><span className="font-medium text-ink tabular-nums">{running}</span> {t(running > 1 ? 'cardPage.run.busy.other' : 'cardPage.run.busy.one')}</li> : null}
            <li>{t('cardPage.run.branch')} <span className="font-mono">{plan.branch}</span></li>
          </ul>
        ) : <p className="text-xs text-ink-faint">{t('cardPage.run.reading')}</p>}
        {plan?.cycle.length ? <p className="text-xs text-critical">{t('cardPage.run.cycle', { cards: plan.cycle.map((number) => `#${number}`).join(', ') })}</p> : null}
        <label className="flex items-center justify-between gap-2 text-xs text-ink-soft">
          {t('cardPage.run.concurrency')}
          <select value={concurrency} onChange={(event) => setConcurrency(Number(event.target.value))} className="rounded-md border border-line bg-canvas px-1.5 py-0.5 text-sm text-ink">
            {Array.from({ length: MAX_CARD_RUN_CONCURRENCY }, (_, index) => index + 1).map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </label>
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>{t('cardPage.cancel')}</Button>
          <Button size="sm" variant="secondary" icon={<Play size={14} />} disabled={!plan || plan.cycle.length > 0 || ready === 0 || launch.isPending} onClick={() => launch.mutate({ mode: 'auto', concurrency, confined: null }, { onSuccess: () => setOpen(false) })}>
            {t('cardPage.run.launch')}
          </Button>
        </div>
        {launch.isError ? <p role="alert" className="text-xs text-critical">{t('cardPage.run.failed', { error: String(launch.error) })}</p> : null}
      </div>
    </Popover>
  )
}

/**
 * Le ⋯ d'une étape : la marquer terminée (traitée dans la session de la carte mère, sans
 * session à elle), et tracer à la main ce qu'elle attend, pour que les vagues ne viennent
 * pas que des agents.
 */
export function StepMenu({ projectId, child, siblings, onError }: {
  projectId: string
  child: CardDto
  siblings: CardDto[]
  /** Un lien qui n'a pas pu se poser ou se retirer, dit en clair ; `null` quand un geste réussit. */
  onError: (message: string | null) => void
}) {
  const t = useTranslate()
  const [picking, setPicking] = useState(false)
  const move = useMoveCard()
  const queryClient = useQueryClient()
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
  const link = (request: Promise<unknown>, failure: string) =>
    void request.then(
      () => {
        onError(null)
        return refresh()
      },
      (error: unknown) => onError(t('cardPage.step.linkFailed', { what: failure, error: error instanceof Error ? error.message : String(error) })),
    )
  const waits = child.blockedBy.filter((link) => siblings.some((sibling) => sibling.id === link.id))
  const candidates = siblings.filter((sibling) => sibling.id !== child.id && !waits.some((link) => link.id === sibling.id) && sibling.column !== 'abandoned')
  return (
    <span onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()} className="shrink-0">
      <Menu trigger={<IconButton label={t('cardPage.step.menu', { number: child.number })} size="sm" className="opacity-0 group-hover/node:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"><MoreHorizontal size={14} /></IconButton>}>
        <MenuItem icon={<Check size={14} />} disabled={child.column === 'done'} onSelect={() => move.mutate({ id: child.id, projectId, column: 'done' })}>{t('cardPage.step.done')}</MenuItem>
        <MenuItem icon={<Link2 size={14} />} onSelect={() => setPicking(true)}>{t('cardPage.step.waitFor')}</MenuItem>
        {waits.length ? <MenuSeparator /> : null}
        {waits.map((waited) => (
          <MenuItem key={waited.id} icon={<Unlink size={14} />} onSelect={() => link(api.delete(`/api/cards/${waited.id}/blocks/${child.id}`), t('cardPage.step.noLongerWaits', { number: waited.number }))}>
            {t('cardPage.step.noLongerWaits', { number: waited.number })}
          </MenuItem>
        ))}
      </Menu>
      <PickerDialog
        title={t('cardPage.step.waitsTitle', { number: child.number })}
        items={candidates}
        keyOf={(card) => card.id}
        labelOf={(card) => card.title}
        hintOf={(card) => `#${card.number}`}
        searchOf={(card) => `${card.number} ${card.title}`}
        open={picking}
        onOpenChange={setPicking}
        onPick={(card) => {
          setPicking(false)
          link(api.post(`/api/cards/${card.id}/blocks`, { blockedId: child.id }), t('cardPage.step.waitsOn', { number: child.number, other: card.number }))
        }}
        placeholder={t('cardPage.step.searchPlaceholder')}
        empty={t('cardPage.step.searchEmpty')}
      />
    </span>
  )
}
