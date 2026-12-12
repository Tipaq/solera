import { ArrowLeft, CalendarDays, Copy, CornerLeftUp, Link2, Lock, LockOpen, Plus } from 'lucide-react'
import { forwardRef, useMemo, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { CardDto, CardLinkDto } from '@solera/protocol'
import { EmptyLine, Popover, cx } from '@solera/ui'
import { SearchLine } from '../../components/SearchLine'
import { CardLabel } from '../../components/cards/CardLabel'
import { api } from '../../lib/api'
import { ancestorIds, descendantIds, useAddCardRelation, useCards, useUpdateCard } from '../../lib/cards'
import { dayFromInput } from '../../lib/dates'
import { queryKeys } from '../../lib/query-keys'

/*
 * PROTOTYPE JETABLE (#352) — ajouter une propriété en un seul popover, comme Linear :
 * on choisit la propriété, puis, sans changer de fenêtre, la carte (recherche) ou la date
 * (raccourcis). Le choix s'enregistre aussitôt et ferme : pas d'éditeur intermédiaire,
 * pas de « OK ». Une propriété à valeur unique déjà posée ne s'y propose plus.
 */

type Kind = 'parent' | 'due' | 'blockedBy' | 'blocks' | 'related' | 'duplicate'

const KINDS: { kind: Kind; label: string; icon: ReactNode; hint: string }[] = [
  { kind: 'parent', label: 'Parente', icon: <CornerLeftUp size={14} />, hint: 'la carte dont elle fait partie' },
  { kind: 'due', label: 'Échéance', icon: <CalendarDays size={14} />, hint: 'une date' },
  { kind: 'blockedBy', label: 'Attend', icon: <Lock size={14} />, hint: 'une carte à finir avant' },
  { kind: 'blocks', label: 'Débloque', icon: <LockOpen size={14} />, hint: 'une carte qui attend celle-ci' },
  { kind: 'related', label: 'Liée à', icon: <Link2 size={14} />, hint: 'un lien informatif' },
  { kind: 'duplicate', label: 'Doublon de', icon: <Copy size={14} />, hint: "l'originale" },
]

const DAY = 86_400_000

/** Une carte pas encore créée : la fenêtre de création garde les valeurs et les reçoit d'ici. */
export interface DraftProps {
  parent: CardLinkDto | null
  dueAt: number | null
  onParent: (card: CardLinkDto) => void
  onDue: (dueAt: number) => void
}

export function PropertyAdder({ card, draft, projectId, trigger, align = 'start' }: { card?: CardDto; draft?: DraftProps; projectId: string; trigger: ReactNode; align?: 'start' | 'end' }) {
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<Kind | null>(null)
  const [query, setQuery] = useState('')
  const { data: cards } = useCards(open ? projectId : undefined)
  const update = useUpdateCard(projectId)
  const relate = useAddCardRelation(projectId, card?.id ?? '')
  const queryClient = useQueryClient()

  const close = (next: boolean) => {
    setOpen(next)
    if (!next) {
      setKind(null)
      setQuery('')
    }
  }

  const offered = draft
    ? KINDS.filter(({ kind: entry }) => (entry === 'parent' && !draft.parent) || (entry === 'due' && draft.dueAt === null))
    : KINDS.filter(({ kind: entry }) =>
        entry === 'parent' ? !card?.parent : entry === 'due' ? card?.dueAt === null : entry === 'duplicate' ? !card?.duplicateOf : true,
      )

  // Les cartes qu'on ne peut pas choisir : elle-même, ce qui ferait boucle, ce qui est déjà lié.
  const excluded = useMemo(() => {
    const all = cards ?? []
    const ids = new Set<string>()
    if (!card) return ids
    ids.add(card.id)
    if (kind === 'parent') descendantIds(all, card.id).forEach((id) => ids.add(id))
    if (kind === 'blockedBy' || kind === 'blocks') [...card.blocks, ...card.blockedBy].forEach((link) => ids.add(link.id))
    if (kind === 'related') card.related.forEach((link) => ids.add(link.id))
    if (kind === 'blocks' || kind === 'blockedBy') ancestorIds(all, card).forEach((id) => ids.add(id))
    return ids
  }, [cards, card, kind])

  const results = useMemo(() => {
    const text = query.trim().toLowerCase()
    return (cards ?? [])
      .filter((other) => !excluded.has(other.id) && other.column !== 'abandoned')
      .filter((other) => !text || other.title.toLowerCase().includes(text) || String(other.number).startsWith(text.replace(/^#/, '')))
      // Au repos : les ouvertes d'abord, les plus récentes en tête.
      .sort((a, b) => Number(a.column === 'done') - Number(b.column === 'done') || b.updatedAt - a.updatedAt)
      .slice(0, 12)
  }, [cards, excluded, query])

  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.cards.ofProject(projectId) })
  const pick = (other: CardDto) => {
    if (draft) {
      draft.onParent({ id: other.id, number: other.number, title: other.title, column: other.column })
      return close(false)
    }
    if (!card) return
    if (kind === 'parent') update.mutate({ id: card.id, parentId: other.id })
    if (kind === 'duplicate') relate.mutate({ kind: 'duplicate_of', targetId: other.id })
    if (kind === 'related') relate.mutate({ kind: 'related', targetId: other.id })
    if (kind === 'blocks') void api.post(`/api/cards/${card.id}/blocks`, { blockedId: other.id }).then(refresh)
    if (kind === 'blockedBy') void api.post(`/api/cards/${other.id}/blocks`, { blockedId: card.id }).then(refresh)
    close(false)
  }
  const setDue = (dueAt: number | null) => {
    if (dueAt === null) return
    if (draft) {
      draft.onDue(dueAt)
      return close(false)
    }
    if (!card) return
    update.mutate({ id: card.id, dueAt })
    close(false)
  }
  const today = new Date()
  today.setHours(12, 0, 0, 0)
  const step = KINDS.find((entry) => entry.kind === kind)

  return (
    <Popover open={open} onOpenChange={close} side="bottom" align={align} label="Ajouter une propriété" trigger={trigger} className="w-80 max-w-[90vw]">
      {step === undefined ? (
        <ul className="flex flex-col p-1">
          {offered.map((entry) => (
            <li key={entry.kind}>
              <button type="button" onClick={() => setKind(entry.kind)} className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-sm text-ink-soft hover:bg-accent-wash hover:text-ink">
                <span className="flex size-4 shrink-0 items-center justify-center text-ink-faint">{entry.icon}</span>
                <span className="shrink-0">{entry.label}</span>
                <span className="min-w-0 truncate text-xs text-ink-faint">{entry.hint}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <div className="flex flex-col">
          <div className="flex items-center gap-1.5 border-b border-line px-2 py-1.5 text-xs text-ink-faint">
            <button type="button" aria-label="Retour" onClick={() => { setKind(null); setQuery('') }} className="flex size-6 items-center justify-center rounded hover:bg-surface-high hover:text-ink"><ArrowLeft size={13} /></button>
            <span className="flex size-4 items-center justify-center">{step.icon}</span>
            <span className="font-medium text-ink">{step.label}</span>
          </div>
          {kind === 'due' ? (
            <div className="flex flex-col p-1">
              {[
                { label: "Aujourd'hui", at: today.getTime() },
                { label: 'Demain', at: today.getTime() + DAY },
                { label: 'Dans une semaine', at: today.getTime() + 7 * DAY },
                { label: 'Dans deux semaines', at: today.getTime() + 14 * DAY },
              ].map((entry) => (
                <button key={entry.label} type="button" onClick={() => setDue(entry.at)} className="flex items-center justify-between rounded-md px-2 py-1.5 text-left text-sm text-ink-soft hover:bg-accent-wash hover:text-ink">
                  {entry.label}
                  <span className="text-xs text-ink-faint">{new Date(entry.at).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' })}</span>
                </button>
              ))}
              <label className="mt-1 flex items-center justify-between gap-2 border-t border-line px-2 pt-2 pb-1 text-sm text-ink-soft">
                Autre date
                <input type="date" onChange={(event) => setDue(dayFromInput(event.target.value))} className="rounded-md border border-line bg-canvas px-1.5 py-0.5 text-sm text-ink outline-none focus:border-accent" />
              </label>
            </div>
          ) : (
            <>
              <div className="p-1.5">
                <SearchLine dense autoFocus value={query} onChange={(event) => setQuery(event.target.value)} label="Chercher une carte" placeholder="Chercher, #numéro…" />
              </div>
              {results.length ? (
                <ul className="flex max-h-72 flex-col overflow-y-auto p-1 pt-0">
                  {results.map((other) => (
                    <li key={other.id}>
                      <button type="button" onClick={() => pick(other)} className={cx('flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent-wash hover:text-ink', other.column === 'done' ? 'text-ink-faint' : 'text-ink-soft')}>
                        <CardLabel number={other.number} title={other.title} className="min-w-0 truncate" />
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyLine className="px-3 pb-3">{query.trim() ? 'Aucune carte ne correspond' : 'Aucune carte à proposer'}</EmptyLine>
              )}
            </>
          )}
        </div>
      )}
    </Popover>
  )
}

/** Le bouton « + Ajouter … » du bas des Infos, le même pour une propriété et un fichier. */
export const AddButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement>>(function AddButton({ children, ...props }, ref) {
  return (
    <button ref={ref} type="button" {...props} className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-ink-faint transition-colors hover:bg-accent-wash/60 hover:text-ink disabled:opacity-50">
      <Plus size={13} />
      {children}
    </button>
  )
})
