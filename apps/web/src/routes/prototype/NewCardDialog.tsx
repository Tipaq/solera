import { CalendarDays, CornerLeftUp, Sparkles, X } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import type { CardLinkDto, ProjectDto } from '@solera/protocol'
import { Button, Dialog, cx } from '@solera/ui'
import { CardChooser } from '../../components/board/CardChooser'
import { ProjectPip } from '../../components/places/ProjectPip'
import { useCreateCard, useUpdateCard } from '../../lib/cards'
import { dayFromInput, dayInputValue } from '../../lib/dates'
import { newSessionHref } from '../../lib/hrefs'

/*
 * PROTOTYPE JETABLE (#352) — créer une carte comme dans Linear : une fenêtre, un titre en
 * gros, une description dessous, les propriétés en pastilles au pied, Cmd+Entrée pour
 * créer, « Créer d'autres » pour enchaîner. Pour une idée encore floue, « Faire préparer
 * par un agent » crée la carte « à préciser » avec le texte tel quel, et ouvre une session
 * dessus dont le premier message (pré-rempli, pas envoyé) lui demande de la mettre au clair.
 */

type State = 'todo' | 'clarify'

export function NewCardDialog({ project, open, onOpenChange }: { project: ProjectDto; open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate()
  const create = useCreateCard(project.id)
  const update = useUpdateCard(project.id)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [state, setState] = useState<State>('todo')
  const [parent, setParent] = useState<CardLinkDto | null>(null)
  const [dueAt, setDueAt] = useState<number | null>(null)
  const [more, setMore] = useState(false)

  const reset = () => {
    setTitle('')
    setDescription('')
    setParent(null)
    setDueAt(null)
    setState('todo')
  }
  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) reset()
  }

  const submit = () => {
    if (!title.trim() || create.isPending) return
    create.mutate(
      { title: title.trim(), description: description.trim() || undefined, column: 'todo', parentId: parent?.id, dueAt },
      {
        onSuccess: (card) => {
          if (state === 'clarify') update.mutate({ id: card.id, toClarify: true })
          if (more) return reset()
          close(false)
          navigate(`/cartes/${project.id}/${card.number}`)
        },
      },
    )
  }

  /** L'idée floue : la carte part « à préciser », une session la met au clair. */
  const prepare = () => {
    const text = [title.trim(), description.trim()].filter(Boolean).join('\n\n')
    if (!text || create.isPending) return
    create.mutate(
      { title: title.trim() || firstWords(description), description: description.trim() || undefined, column: 'todo', parentId: parent?.id, dueAt },
      {
        onSuccess: (card) => {
          update.mutate({ id: card.id, toClarify: true })
          close(false)
          navigate(newSessionHref(project.id, {
            card: card.id,
            prompt: `Prépare la carte #${card.number} à partir de ce que j'en ai écrit : donne-lui un titre net et une description claire, pose-moi les questions qui manquent, et propose de la découper si elle est trop grosse.`,
          }))
        },
      },
    )
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      submit()
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      width="content"
      title={<span className="flex items-center gap-1.5 text-sm font-normal text-ink-soft"><ProjectPip project={project} plain /> <span className="text-ink-faint">›</span> Nouvelle carte</span>}
    >
      <div className="flex flex-col gap-1 px-5 pt-1 pb-3" onKeyDown={onKeyDown}>
        <input
          autoFocus
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Titre de la carte"
          aria-label="Titre"
          className="w-full bg-transparent text-lg font-semibold text-ink outline-none placeholder:text-ink-faint"
        />
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Ajouter une description… (markdown)"
          aria-label="Description"
          rows={6}
          className="min-h-32 w-full resize-y bg-transparent text-sm leading-relaxed text-ink-soft outline-none placeholder:text-ink-faint"
        />
        <div className="flex flex-wrap items-center gap-1.5 pt-1">
          <Chip active={state === 'clarify'} onClick={() => setState(state === 'todo' ? 'clarify' : 'todo')}>
            <span className={cx('size-2 rounded-full', state === 'clarify' ? 'bg-caution' : 'bg-ink-faint/50')} />
            {state === 'clarify' ? 'À préciser' : 'À faire'}
          </Chip>
          <CardChooser
            projectId={project.id}
            label="Choisir la parente"
            excludeIds={parent ? [parent.id] : []}
            onPick={setParent}
            trigger={
              <span>
                <Chip active={parent !== null}>
                  <CornerLeftUp size={12} />
                  {parent ? <span className="max-w-48 truncate">#{parent.number} {parent.title}</span> : 'Parente'}
                  {parent ? <X size={11} className="text-ink-faint hover:text-ink" onClick={(event) => { event.stopPropagation(); setParent(null) }} /> : null}
                </Chip>
              </span>
            }
          />
          <label className={chipClass(dueAt !== null)}>
            <CalendarDays size={12} />
            {dueAt === null ? 'Échéance' : null}
            <input
              type="date"
              value={dueAt === null ? '' : dayInputValue(dueAt)}
              onChange={(event) => setDueAt(dayFromInput(event.target.value))}
              className={cx('bg-transparent text-xs outline-none', dueAt === null && 'w-4 opacity-0')}
            />
          </label>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        <Button size="sm" variant="ghost" icon={<Sparkles size={14} />} disabled={(!title.trim() && !description.trim()) || create.isPending} onClick={prepare}>
          Faire préparer par un agent
        </Button>
        <label className="ml-auto flex items-center gap-1.5 text-xs text-ink-soft">
          <input type="checkbox" checked={more} onChange={(event) => setMore(event.target.checked)} />
          Créer d'autres
        </label>
        <Button size="sm" variant="secondary" disabled={!title.trim() || create.isPending} onClick={submit}>
          Créer la carte <kbd className="ml-1 text-micro text-ink-faint">⌘↵</kbd>
        </Button>
      </div>
    </Dialog>
  )
}

const chipClass = (active: boolean) =>
  cx('inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border px-2 text-xs transition-colors', active ? 'border-line-strong text-ink' : 'border-line text-ink-soft hover:border-line-strong hover:text-ink')

function Chip({ active, onClick, children }: { active: boolean; onClick?: () => void; children: ReactNode }) {
  return <button type="button" onClick={onClick} className={chipClass(active)}>{children}</button>
}

/** Un titre provisoire tiré de la description, quand on n'en a pas écrit. */
function firstWords(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 77)}…` : line || 'Idée à préparer'
}
