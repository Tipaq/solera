import { Fragment, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js'
import { Link, useSearchParams } from 'react-router-dom'
import type { CardDto } from '@solera/protocol'
import { Tooltip, cx } from '@solera/ui'
import { AgentIcon } from '../AgentIcon'
import { CardInfoButton } from './CardInfoButton'
import { CARD_DOT } from '../board/columns'
import { chainOf } from './chain'
import { cardDestinationHref } from '../../lib/card-destination'
import { awaitsMe, cardState, isLate, isOpen, liveSessions, loadedStatus, type CardState, type StatusOf } from '../../lib/card-state'
import { formatDay } from '../../lib/format'
import { useTranslate, pluralOf } from '../../lib/i18n'
import { layersOf, waveProgress, wavesOf } from '../../lib/milestone-model'
import { useElementSize } from '../../lib/element-size'
import { CardLabel } from './CardLabel'

/** Un nœud du graphe des vagues : cadre et fond, au ton de l'état. */
const STATE_NODE: Record<CardState, string> = {
  todo: 'border-line-strong bg-surface',
  blocked: 'border-caution/60 bg-caution/8',
  running: 'border-accent/70 bg-accent-wash/60',
  review: 'border-positive/60 bg-positive/8',
  done: 'border-positive/40 bg-positive/5',
  abandoned: 'border-dashed border-line opacity-50',
}

/** Largeur minimale d'une colonne : en dessous, le titre ne tient plus sur deux lignes. */
const MIN_COL = 220
/** La largeur maximale d'une vague. */
const MAX_COL = 300
/** Le couloir entre deux vagues, où passent les arêtes. */
const GAP = 56
const NODE_H = 76
const NODE_GAP = 12
const HEAD_H = 52
/** En dessous, les vagues s'empilent : une colonne par vague ne tient plus. */
const STACK_BELOW = 560

/** La pointe d'une arête : au repos, éclairée par le survol, ou qui ferme un cycle. */
const TIPS = { rest: 'fill-ink-faint/60', lit: 'fill-accent', cycle: 'fill-critical' } as const

const numbers = (links: readonly { number: number }[]) => links.map((link) => `#${link.number}`).join(', ')

/**
 * Un jalon en **vagues** (VAG-3..10) : une colonne par étage de dépendances, de gauche à
 * droite, qui remplissent toute la largeur. Les nœuds ont tous la même taille ; les
 * arêtes passent en coudes par le couloir entre deux vagues, et le survol d'une carte
 * éclaire sa chaîne, comme au Gantt. Étroit (téléphone), les vagues s'empilent et les
 * liens s'écrivent en clair (« après #N »). Les abandonnées n'y sont pas.
 */
export function WaveGraph({
  projectId,
  cards,
  concurrency,
  launchedAt,
  statusOf = loadedStatus,
  renderNode,
  nodeHeight = NODE_H,
}: {
  projectId: string
  cards: readonly CardDto[]
  concurrency: number
  launchedAt: number | null
  statusOf?: StatusOf
  /** La hauteur d'un nœud, quand `renderNode` en montre plus. */
  nodeHeight?: number
  /** Remplacer le contenu d'un nœud, en gardant la mise en page et les arêtes. */
  renderNode?: (card: CardDto, view: { dimmed: boolean; lit: boolean; onHover: (id: string | null) => void; style: CSSProperties }) => ReactNode
}) {
  const t = useTranslate()
  const box = useRef<HTMLDivElement>(null)
  const { width } = useElementSize(box)
  const [hovered, setHovered] = useState<string | null>(null)

  // L'ordre dans chaque vague limite les croisements (Sugiyama, barycentres).
  const waves = useMemo(() => orderWaves(wavesOf(cards)), [cards])
  const shown = useMemo(() => waves.flat(), [waves])
  const inMilestone = useMemo(() => layersOf(shown), [shown])
  const chain = useMemo(() => chainOf(shown, hovered), [shown, hovered])
  const added = launchedAt === null ? [] : shown.filter((card) => card.createdAt > launchedAt)
  const addedIds = new Set(added.map((card) => card.id))
  const stacked = width > 0 && width < STACK_BELOW

  const count = Math.max(1, waves.length)
  // Une colonne garde une largeur bornée : une seule vague ne s'étire plus sur toute la page.
  const column = Math.min(MAX_COL, Math.max(MIN_COL, (width - GAP * (count - 1)) / count))
  const grid = new Map<string, { x: number; y: number }>()
  waves.forEach((wave, index) =>
    wave.forEach((card, row) => grid.set(card.id, { x: index * (column + GAP), y: HEAD_H + row * (nodeHeight + NODE_GAP) })),
  )
  // La mise en page d'ELK quand elle est prête, la grille en attendant.
  const elk = useElkLayout(waves, column, nodeHeight, !stacked && width > 0)
  const position = elk?.positions ?? grid
  const height = elk ? elk.height : HEAD_H + Math.max(0, ...waves.map((wave) => wave.length)) * (nodeHeight + NODE_GAP) - NODE_GAP
  const total = elk ? elk.width : count * column + (count - 1) * GAP
  const headX = (index: number) => elk?.layerX[index] ?? index * (column + GAP)

  const node = (card: CardDto, style: CSSProperties = { minHeight: nodeHeight }) => renderNode ? (
    <Fragment key={card.id}>{renderNode(card, { dimmed: chain !== null && !chain.has(card.id), lit: chain !== null && chain.has(card.id), onHover: setHovered, style })}</Fragment>
  ) : (
    <WaveNode
      key={card.id}
      projectId={projectId}
      card={card}
      added={addedIds.has(card.id)}
      dimmed={chain !== null && !chain.has(card.id)}
      lit={chain !== null && chain.has(card.id)}
      onHover={setHovered}
      style={style}
      showAfter={stacked}
      inMilestone={inMilestone}
      statusOf={statusOf}
    />
  )

  return (
    <div ref={box} className="min-w-0">
      {width === 0 ? null : stacked ? (
        <ol className="flex flex-col gap-4">
          {waves.map((wave, index) => (
            <li key={index} className="flex flex-col gap-2">
              <WaveHead index={index} wave={wave} concurrency={concurrency} />
              <div className="flex flex-col gap-2">{wave.map((card) => node(card))}</div>
            </li>
          ))}
        </ol>
      ) : (
        <div className={cx(total > width + 1 && 'overflow-x-auto')} onMouseLeave={() => setHovered(null)}>
          <div className="relative" style={{ width: total, height }}>
            {waves.map((wave, index) => (
              <div key={index} className="absolute top-0" style={{ left: headX(index), width: column, height: HEAD_H - 10 }}>
                <WaveHead index={index} wave={wave} concurrency={concurrency} />
              </div>
            ))}
            <Edges cards={shown} position={position} column={column} chain={chain} width={total} height={height} nodeHeight={nodeHeight} routes={elk?.routes} />
            {shown.map((card) => {
              const at = position.get(card.id)!
              return node(card, { position: 'absolute', left: at.x, top: at.y, width: column, height: nodeHeight })
            })}
          </div>
        </div>
      )}
      {added.length ? (
        <p className="mt-3 text-xs text-caution">{t('milestone.waves.addedList', { cards: numbers(added) })}</p>
      ) : null}
    </div>
  )
}

/** L'en-tête d'une vague (VAG-5) : son rang, ce qui y reste ouvert, une barrette par carte. */
function WaveHead({ index, wave, concurrency }: { index: number; wave: readonly CardDto[]; concurrency: number }) {
  const t = useTranslate()
  const progress = waveProgress(wave, concurrency)
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline gap-2">
        <span className="text-xs font-medium text-ink-soft">{t('milestone.waves.wave', { number: index + 1 })}</span>
        <span className="truncate text-xs text-ink-faint">
          {/* Le nombre de passes ne disait rien d'utile, seul le reste ouvert compte. */}
          {progress.kind === 'finished'
            ? t('milestone.waves.finished')
            : t(`milestone.waves.open.${pluralOf(progress.open)}`, { count: progress.open })}
        </span>
      </div>
      <span aria-hidden className="flex gap-0.5 opacity-70">
        {wave.map((card) => (
          <span key={card.id} className={cx('h-px flex-1', CARD_DOT[cardState(card)])} />
        ))}
      </span>
    </div>
  )
}

/**
 * Une carte du graphe (VAG-6), qui mène à sa destination : sa session, ou sa fiche si
 * une session l'attend — elle passe alors en ambre, sans recopier la demande, qui vit
 * dans « Ce qui t'attend ».
 */
function WaveNode({
  projectId,
  card,
  added,
  dimmed,
  lit,
  onHover,
  style,
  showAfter,
  inMilestone,
  statusOf,
}: {
  projectId: string
  card: CardDto
  added: boolean
  dimmed: boolean
  lit: boolean
  onHover: (id: string | null) => void
  style: CSSProperties
  showAfter: boolean
  inMilestone: ReadonlyMap<string, number>
  statusOf: StatusOf
}) {
  const t = useTranslate()
  const [search] = useSearchParams()
  const state = cardState(card)
  const live = liveSessions(card, statusOf)
  const late = isLate(card)
  const done = state === 'done'
  const waiting = card.blockedBy.filter(isOpen)
  const after = card.blockedBy.filter((link) => inMilestone.has(link.id))
  const asking = awaitsMe(card, statusOf)

  return (
    <Link
      to={cardDestinationHref(projectId, card, { statusOf, search })}
      style={style}
      onMouseEnter={() => onHover(card.id)}
      onFocus={() => onHover(card.id)}
      onBlur={() => onHover(null)}
      className={cx(
        'flex flex-col justify-between gap-1 rounded-xl border px-2.5 py-2 transition-[opacity,box-shadow,border-color] duration-150',
        'hover:border-accent focus-visible:outline-2 focus-visible:outline-accent',
        STATE_NODE[state],
        done && 'opacity-70',
        dimmed && 'opacity-30',
        // Un contour et non une ombre : le thème contrasté annule les ombres.
        lit && 'outline-2 outline-offset-0 outline-accent',
        late && 'ring-1 ring-critical/70',
        asking && 'border-caution bg-caution/10 ring-2 ring-caution/30',
      )}
    >
      <span className="flex min-w-0 items-start gap-1.5 text-sm leading-snug">
        <span
          aria-hidden
          className={cx(
            'mt-1.5 size-2 shrink-0 rounded-full',
            asking ? 'bg-caution' : CARD_DOT[state],
            !asking && state === 'running' && 'animate-pulse',
          )}
        />
        <CardLabel wrap number={card.number} title={card.title} className="line-clamp-2 min-w-0 flex-1 text-ink" />
        <CardInfoButton card={card} className="-mt-0.5 -mr-1" />
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-ink-faint">
        <span className={cx('shrink-0', asking && 'font-medium text-caution')}>
          {asking ? t('milestone.waves.awaiting') : t(`card.state.${state}`)}
        </span>
        {waiting.length && !done ? (
          <span className="min-w-0 truncate text-caution">{t('milestone.waves.by', { cards: numbers(waiting) })}</span>
        ) : showAfter && after.length ? (
          <span className="min-w-0 truncate">{t('milestone.waves.after', { cards: numbers(after) })}</span>
        ) : null}
        {added ? <span className="shrink-0 text-caution">{t('milestone.waves.added')}</span> : null}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          {live.map((session) => {
            const awaiting = statusOf(session) === 'awaiting_input'
            return (
              <Tooltip key={session.id} label={t(awaiting ? 'milestone.waves.awaiting' : 'milestone.waves.running')}>
                <span className={cx('rounded-full p-0.5', awaiting ? 'bg-caution/20' : 'bg-accent/15')}>
                  <AgentIcon agent={session.agent} size={12} />
                </span>
              </Tooltip>
            )
          })}
          {card.dueAt !== null && !done ? (
            <span className={cx('tabular-nums', late && 'font-medium text-critical')}>{formatDay(card.dueAt)}</span>
          ) : null}
        </span>
      </span>
    </Link>
  )
}

/**
 * Les arêtes (VAG-7), du bord droit du bloqueur au bord gauche de la bloquée, en coudes
 * par le milieu du couloir ; en pointillé tant que le bloqueur n'est pas fait. Une arête
 * qui remonte (cycle) passe par-dessus, en pointillé rouge.
 */
function Edges({
  cards,
  position,
  column,
  chain,
  width,
  height,
  nodeHeight,
  routes,
}: {
  /** Les tracés calculés par ELK, par lien `source->cible`. */
  routes?: ReadonlyMap<string, [number, number][]>
  cards: readonly CardDto[]
  position: ReadonlyMap<string, { x: number; y: number }>
  column: number
  chain: ReadonlySet<string> | null
  width: number
  height: number
  nodeHeight: number
}) {
  const arrow = `wave-arrow-${useId().replace(/:/g, '')}`
  const edges = reduceEdges(cards.flatMap((card) =>
    card.blockedBy
      .filter((link) => position.has(link.id))
      .map((link) => ({ from: link.id, to: card.id, done: link.column === 'done' })),
  ))
  /*
    Le tracé des liens, en coudes dans les couloirs entre vagues.

    Deux liens ne se rejoignent que s'ils partent de la même carte ou vont à la même :
    - une carte sort ses liens un peu au-dessus de son milieu, et les reçoit un peu
      au-dessous. Une sortie et une entrée d'une même rangée ne se superposent donc jamais ;
    - dans un couloir, chaque cible a sa voie (ce qui y va s'y réunit, une seule flèche), et
      une source qui se divise a la sienne (un tronc qui se partage). Un lien prend la voie
      du côté le plus chargé ;
    - un lien qui saute des vagues ne file pas à hauteur de rangée, où il croiserait les
      sorties des cartes qu'il longe : il descend dans l'interstice entre deux rangées le plus
      proche de sa cible, et y court jusqu'au couloir de celle-ci.
  */
  const exitY = (p: { y: number }) => p.y + nodeHeight * 0.4
  const entryY = (p: { y: number }) => p.y + nodeHeight * 0.6
  const step = column + GAP
  const isLong = (edge: { from: string; to: string }) => position.get(edge.to)!.x - position.get(edge.from)!.x > step + 1
  const corridorOf = (edge: { to: string }) => position.get(edge.to)!.x
  const firstCorridor = (edge: { from: string }) => position.get(edge.from)!.x + step
  const fanOut = new Map<string, number>()
  const fanIn = new Map<string, number>()
  for (const edge of edges) {
    if (isLong(edge)) continue
    const key = `${edge.from}@${corridorOf(edge)}`
    fanOut.set(key, (fanOut.get(key) ?? 0) + 1)
    fanIn.set(edge.to, (fanIn.get(edge.to) ?? 0) + 1)
  }
  for (const edge of edges) if (isLong(edge)) fanIn.set(edge.to, (fanIn.get(edge.to) ?? 0) + 1)
  /** La voie d'un lien court, ou de l'arrivée d'un lien long : celle de sa cible ou de sa source. */
  const keyOf = (edge: { from: string; to: string }) => {
    if (isLong(edge)) return `t:${edge.to}`
    const out = fanOut.get(`${edge.from}@${corridorOf(edge)}`) ?? 1
    return out > (fanIn.get(edge.to) ?? 1) ? `s:${edge.from}@${corridorOf(edge)}` : `t:${edge.to}`
  }
  const departKey = (edge: { from: string }) => `s:${edge.from}@${firstCorridor(edge)}`
  const byCorridor = new Map<number, string[]>()
  const claim = (bx: number, key: string) => {
    const list = byCorridor.get(bx) ?? byCorridor.set(bx, []).get(bx)!
    if (!list.includes(key)) list.push(key)
  }
  for (const edge of edges) {
    claim(corridorOf(edge), keyOf(edge))
    if (isLong(edge)) claim(firstCorridor(edge), departKey(edge))
  }
  const yOfKey = (key: string) => {
    const id = key.slice(2).split('@')[0]!
    return key.startsWith('s:') ? exitY(position.get(id)!) : entryY(position.get(id)!)
  }
  const lanes = new Map<string, number>()
  const first = 10
  const last = 22
  for (const [bx, keys] of byCorridor) {
    keys.sort((p, q) => Number(p.startsWith('t:')) - Number(q.startsWith('t:')) || yOfKey(p) - yOfKey(q))
    const span = GAP - first - last
    keys.forEach((key, index) => lanes.set(`${key}#${bx}`, keys.length === 1 ? bx - GAP / 2 : bx - GAP + first + (index * span) / (keys.length - 1)))
  }
  const lane = (key: string, bx: number) => lanes.get(`${key}#${bx}`) ?? bx - GAP / 2
  // Les interstices entre rangées, et qui y court : deux liens longs d'un même interstice
  // s'y décalent d'un cran pour ne pas se confondre.
  const gaps = Array.from({ length: Math.ceil((height - HEAD_H) / (nodeHeight + NODE_GAP)) + 1 }, (_, k) => HEAD_H + k * (nodeHeight + NODE_GAP) - NODE_GAP / 2)
  const gapUse = new Map<number, number>()
  const channelOf = (target: number) => {
    const y = gaps.reduce((best, value) => (Math.abs(value - target) < Math.abs(best - target) ? value : best), gaps[0]!)
    const used = gapUse.get(y) ?? 0
    gapUse.set(y, used + 1)
    return y + [0, -3, 3][used % 3]!
  }
  /** Une polyligne à angles droits, coins arrondis. */
  const r = 5
  const polyline = (points: [number, number][]) => {
    const clean = points.filter((point, index) => index === 0 || point[0] !== points[index - 1]![0] || point[1] !== points[index - 1]![1])
    let d = `M ${clean[0]![0]} ${clean[0]![1]}`
    for (let index = 1; index < clean.length; index++) {
      const [x, y] = clean[index]!
      const next = clean[index + 1]
      if (!next) { d += ` L ${x} ${y}`; break }
      const [px, py] = clean[index - 1]!
      const inLen = Math.hypot(x - px, y - py)
      const outLen = Math.hypot(next[0] - x, next[1] - y)
      const k = Math.min(r, inLen / 2, outLen / 2)
      const ax = x - (Math.sign(x - px) * k)
      const ay = y - (Math.sign(y - py) * k)
      const bx = x + (Math.sign(next[0] - x) * k)
      const by = y + (Math.sign(next[1] - y) * k)
      d += ` L ${ax} ${ay} Q ${x} ${y} ${bx} ${by}`
    }
    return d
  }
  return (
    <svg aria-hidden className="pointer-events-none absolute top-0 left-0 overflow-visible" width={width} height={height}>
      {/* Une pointe par teinte : un marqueur ne prend pas la couleur du trait qui le porte. */}
      <defs>
        {Object.entries(TIPS).map(([tone, fill]) => (
          <marker key={tone} id={`${arrow}-${tone}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
            <path d="M0 0 L8 4 L0 8 z" className={fill} />
          </marker>
        ))}
      </defs>
      {edges.map(({ from, to, done }) => {
        const a = position.get(from)!
        const b = position.get(to)!
        const lit = chain !== null && chain.has(from) && chain.has(to)
        const faded = chain !== null && !lit
        const backwards = b.x <= a.x
        let d: string
        // Tracés d'ELK : dessinés plus bas, segments fusionnés (voir `MergedRoutes`). Un lien
        // qui remonte ferme un cycle : il garde son tracé à lui, rouge, même routé par ELK.
        if (!backwards && routes?.has(`${from}->${to}`)) return null
        if (backwards) {
          const x1 = a.x + column / 2
          const x2 = b.x + column / 2
          const top = Math.min(a.y, b.y) - 8
          d = `M ${x1} ${a.y} V ${top} H ${x2} V ${b.y - 2}`
        } else {
          const x1 = a.x + column
          const x2 = b.x - 3
          const ya = exitY(a)
          const yb = entryY(b)
          if (!isLong({ from, to })) {
            const mid = lane(keyOf({ from, to }), b.x)
            d = polyline([[x1, ya], [mid, ya], [mid, yb], [x2, yb]])
          } else {
            const out = lane(departKey({ from }), firstCorridor({ from }))
            const into = lane(keyOf({ from, to }), b.x)
            const channel = channelOf(yb)
            d = polyline([[x1, ya], [out, ya], [out, channel], [into, channel], [into, yb], [x2, yb]])
          }
        }
        const tone = backwards ? 'cycle' : lit ? 'lit' : 'rest'
        return (
          <path
            key={`${from}-${to}`}
            d={d}
            fill="none"
            markerEnd={`url(#${arrow}-${tone})`}
            strokeWidth={1.25}
            strokeDasharray={backwards ? '4 3' : done ? undefined : '5 4'}
            className={cx(
              'transition-opacity duration-150',
              backwards ? 'stroke-critical' : lit ? 'stroke-accent' : 'stroke-ink-faint/60',
              faded && 'opacity-20',
            )}
          />
        )
      })}
      {routes ? <MergedRoutes edges={edges.filter(({ from, to }) => position.get(to)!.x > position.get(from)!.x)} routes={routes} chain={chain} /> : null}
    </svg>
  )
}

/**
 * Les tracés d'ELK, dessinés segment par segment. Des liens fusionnés
 * (même source ou même cible) se superposent sur leur tronc commun ; dessinés chacun en
 * pointillé, leurs tirets se décalaient et comblaient les vides : le tronc paraissait plein.
 * On réunit donc, par teinte, les segments qui se recouvrent en un seul trait, dessiné une
 * fois ; et une seule pointe par arrivée.
 */
function MergedRoutes({ edges, routes, chain }: {
  edges: { from: string; to: string; done: boolean }[]
  routes: ReadonlyMap<string, [number, number][]>
  chain: ReadonlySet<string> | null
}) {
  type Tone = 'open' | 'done' | 'lit'
  const groups: Record<Tone, { v: Map<number, [number, number][]>; h: Map<number, [number, number][]>; tips: Map<string, [number, number]> }> = {
    done: { v: new Map(), h: new Map(), tips: new Map() },
    open: { v: new Map(), h: new Map(), tips: new Map() },
    lit: { v: new Map(), h: new Map(), tips: new Map() },
  }
  const round = (value: number) => Math.round(value * 2) / 2
  for (const edge of edges) {
    const points = routes.get(`${edge.from}->${edge.to}`)
    if (!points) continue
    const tone: Tone = chain !== null && chain.has(edge.from) && chain.has(edge.to) ? 'lit' : edge.done ? 'done' : 'open'
    const group = groups[tone]
    for (let index = 1; index < points.length; index++) {
      const [x1, y1] = points[index - 1]!.map(round) as [number, number]
      const [x2, y2] = points[index]!.map(round) as [number, number]
      if (x1 === x2) (group.v.get(x1) ?? group.v.set(x1, []).get(x1)!).push([Math.min(y1, y2), Math.max(y1, y2)])
      else (group.h.get(y1) ?? group.h.set(y1, []).get(y1)!).push([Math.min(x1, x2), Math.max(x1, x2)])
    }
    const end = points[points.length - 1]!
    group.tips.set(`${end[0]},${end[1]}`, end)
  }
  const union = (intervals: [number, number][]) => {
    const sorted = [...intervals].sort((p, q) => p[0] - q[0])
    const merged: [number, number][] = []
    for (const [start, stop] of sorted) {
      const last = merged[merged.length - 1]
      if (last && start <= last[1] + 0.5) last[1] = Math.max(last[1], stop)
      else merged.push([start, stop])
    }
    return merged
  }
  const faded = chain !== null
  const style: Record<Tone, { stroke: string; fill: string; dash?: string; dim: boolean }> = {
    open: { stroke: 'stroke-ink-faint', fill: 'fill-ink-faint', dash: '5 4', dim: faded },
    done: { stroke: 'stroke-ink-faint', fill: 'fill-ink-faint', dim: faded },
    lit: { stroke: 'stroke-accent', fill: 'fill-accent', dim: false },
  }
  return (
    <>
      {(['done', 'open', 'lit'] as const).map((tone) => {
        const group = groups[tone]
        let d = ''
        for (const [x, list] of group.v) for (const [y1, y2] of union(list)) d += `M ${x} ${y1} V ${y2} `
        for (const [y, list] of group.h) for (const [x1, x2] of union(list)) d += `M ${x1} ${y} H ${x2} `
        return (
          <g key={tone} className={cx('transition-opacity duration-150', style[tone].dim ? 'opacity-20' : tone === 'lit' ? '' : 'opacity-70')}>
            {d ? <path d={d} fill="none" strokeWidth={1.25} strokeDasharray={style[tone].dash} className={style[tone].stroke} /> : null}
            {[...group.tips.values()].map(([x, y]) => (
              <path key={`${x},${y}`} d={`M ${x - 6} ${y - 3.5} L ${x} ${y} L ${x - 6} ${y + 3.5} z`} className={style[tone].fill} />
            ))}
          </g>
        )
      })}
    </>
  )
}

/**
 * L'ordre des cartes dans chaque vague, pour que les liens se croisent le
 * moins possible : la méthode des barycentres de Sugiyama (celle de dagre ou d'ELK). Chaque
 * carte se place à la moyenne des rangs de ce qu'elle attend, puis on repasse dans l'autre
 * sens avec ce qu'elle débloque ; quelques allers-retours suffisent.
 */
function orderWaves(waves: CardDto[][]): CardDto[][] {
  const result = waves.map((wave) => [...wave])
  const rank = new Map<string, number>()
  const refresh = () => result.forEach((wave) => wave.forEach((card, index) => rank.set(card.id, index)))
  const after = new Map<string, string[]>()
  for (const wave of result) for (const card of wave) for (const link of card.blockedBy) (after.get(link.id) ?? after.set(link.id, []).get(link.id)!).push(card.id)
  const center = (ids: string[], fallback: number) => {
    const known = ids.map((id) => rank.get(id)).filter((value): value is number => value !== undefined)
    return known.length ? known.reduce((sum, value) => sum + value, 0) / known.length : fallback
  }
  refresh()
  for (let pass = 0; pass < 4; pass++) {
    for (let index = 1; index < result.length; index++) {
      result[index] = [...result[index]!].sort((a, b) => center(a.blockedBy.map((link) => link.id), rank.get(a.id)!) - center(b.blockedBy.map((link) => link.id), rank.get(b.id)!))
      refresh()
    }
    for (let index = result.length - 2; index >= 0; index--) {
      result[index] = [...result[index]!].sort((a, b) => center(after.get(a.id) ?? [], rank.get(a.id)!) - center(after.get(b.id) ?? [], rank.get(b.id)!))
      refresh()
    }
  }
  return result
}

/**
 * La réduction transitive : un lien A → C se tait quand A → B → C le dit
 * déjà. Le graphe garde le même sens d'ordre avec bien moins de traits.
 */
function reduceEdges<T extends { from: string; to: string }>(edges: T[]): T[] {
  const next = new Map<string, string[]>()
  for (const edge of edges) (next.get(edge.from) ?? next.set(edge.from, []).get(edge.from)!).push(edge.to)
  const reaches = (start: string, goal: string, skip: T) => {
    const seen = new Set<string>()
    const stack = (next.get(start) ?? []).filter((id) => !(start === skip.from && id === skip.to))
    while (stack.length) {
      const id = stack.pop()!
      if (id === goal) return true
      if (seen.has(id)) continue
      seen.add(id)
      stack.push(...(next.get(id) ?? []))
    }
    return false
  }
  return edges.filter((edge) => !reaches(edge.from, edge.to, edge))
}

/*
 * La mise en page des vagues par ELK (Eclipse Layout Kernel, algorithme
 * « layered »), qui applique les conventions du dessin en couches de Sugiyama :
 * - une couche par vague (partitionnement), les liens toujours de gauche à droite ;
 * - un lien qui saute des couches y reçoit des nœuds fictifs, rangés avec les vraies cartes
 *   par la minimisation des croisements : il passe entre les cartes, jamais dessous ;
 * - les cartes se placent face à leurs voisines (Brandes-Köpf) pour redresser les liens ;
 * - routage orthogonal : dans chaque couloir, les segments verticaux sont ordonnés pour
 *   croiser le moins possible, et espacés ; ce qui part d'une même carte ou arrive à une
 *   même carte est fusionné en un seul trait (mergeEdges), et rien d'autre ne se rejoint.
 */
const elk = new ELK()

interface ElkResult {
  positions: Map<string, { x: number; y: number }>
  routes: Map<string, [number, number][]>
  layerX: number[]
  width: number
  height: number
}

function useElkLayout(waves: CardDto[][], column: number, nodeHeight: number, enabled: boolean): ElkResult | null {
  const [result, setResult] = useState<{ key: string; value: ElkResult } | null>(null)
  const ids = new Set(waves.flat().map((card) => card.id))
  const edges = reduceEdges(waves.flat().flatMap((card) => card.blockedBy.filter((link) => ids.has(link.id)).map((link) => ({ from: link.id, to: card.id }))))
  const key = JSON.stringify([column, nodeHeight, waves.map((wave) => wave.map((card) => card.id)), edges])
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    const graph: ElkNode = {
      id: 'root',
      layoutOptions: {
        'elk.algorithm': 'layered',
        'elk.direction': 'RIGHT',
        'elk.edgeRouting': 'ORTHOGONAL',
        'elk.layered.mergeEdges': 'true',
        'elk.partitioning.activate': 'true',
        // Un seul bloc : sans ça, les cartes sans lien partaient en rangée à part, hors des vagues.
        'elk.separateConnectedComponents': 'false',
        // Chaque carte au plus tôt, comme ses vagues : une source reste en vague 1.
        'elk.layered.layering.strategy': 'LONGEST_PATH_SOURCE',
        'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
        'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
        'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
        'elk.spacing.nodeNode': String(NODE_GAP),
        'elk.layered.spacing.nodeNodeBetweenLayers': String(GAP),
        'elk.spacing.edgeNode': '10',
        'elk.spacing.edgeEdge': '8',
        'elk.layered.spacing.edgeNodeBetweenLayers': '14',
        'elk.layered.spacing.edgeEdgeBetweenLayers': '8',
        'elk.padding': '[top=0,left=0,bottom=0,right=4]',
      },
      children: waves.flatMap((wave, index) => wave.map((card) => ({
        id: card.id,
        width: column,
        height: nodeHeight,
        layoutOptions: { 'elk.partitioning.partition': String(index) },
      }))),
      edges: edges.map((edge) => ({ id: `${edge.from}->${edge.to}`, sources: [edge.from], targets: [edge.to] })),
    }
    elk.layout(graph).then((laid) => {
      if (cancelled) return
      const positions = new Map<string, { x: number; y: number }>()
      for (const child of laid.children ?? []) positions.set(child.id, { x: child.x ?? 0, y: (child.y ?? 0) + HEAD_H })
      const routes = new Map<string, [number, number][]>()
      for (const edge of laid.edges ?? []) {
        const section = edge.sections?.[0]
        if (!section) continue
        const points: [number, number][] = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint].map((point) => [point.x, point.y + HEAD_H])
        // La pointe s'arrête juste avant la carte.
        const end = points[points.length - 1]!
        points[points.length - 1] = [end[0] - 3, end[1]]
        routes.set(edge.id, points)
      }
      const layerX = waves.map((wave) => Math.min(...wave.map((card) => positions.get(card.id)?.x ?? 0)))
      setResult({ key, value: { positions, routes, layerX, width: laid.width ?? 0, height: (laid.height ?? 0) + HEAD_H } })
    }).catch(() => {})
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])
  return result && result.key === key ? result.value : null
}
