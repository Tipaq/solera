import { Sparkles, X } from 'lucide-react'
import { useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import type { CardDto, CardLinkDto, ProjectDto } from '@solera/protocol'
import { Button, Dialog } from '@solera/ui'
import { ProjectPip } from '../places/ProjectPip'
import { useCreateCard, useUpdateCard } from '../../lib/cards'
import { useLocale, useTranslate } from '../../lib/i18n'
import { AddButton, PropertyAdder } from './PropertyAdder'
import { SessionLauncher } from './SessionLauncher'

/*
 * Créer une carte comme dans Linear : une fenêtre, un titre en
 * gros, une description dessous, les propriétés ajoutées comme sur la page carte.
 *
 * Préparer est le chemin par défaut (⌘↵) : une carte lancée floue devra de toute façon
 * être précisée, autant que ce soit tout de suite. Elle part « à préciser » et une session
 * s'ouvre dessus, son premier message pré-rempli. Créer sans préparer reste à côté, pour
 * ce qui est déjà net.
 */

export function NewCardDialog({ project, open, onOpenChange }: { project: ProjectDto; open: boolean; onOpenChange: (open: boolean) => void }) {
  const t = useTranslate()
  const locale = useLocale()
  const navigate = useNavigate()
  const create = useCreateCard(project.id)
  const update = useUpdateCard(project.id)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [parent, setParent] = useState<CardLinkDto | null>(null)
  const [dueAt, setDueAt] = useState<number | null>(null)
  // La carte déjà créée par un lancement qui a échoué ensuite : le nouvel essai la reprend.
  const prepared = useRef<CardDto | null>(null)
  const launchRef = useRef<(() => void) | null>(null)

  const reset = () => {
    setTitle('')
    setDescription('')
    setParent(null)
    setDueAt(null)
    prepared.current = null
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
          close(false)
          navigate(`/cartes/${project.id}/${card.number}`)
        },
      },
    )
  }

  const prepPrompt = (number: number) => t('newCard.prepPrompt', { number })

  /** L'idée floue : la carte naît « à préciser » au lancement, et la session part dessus. */
  const prepareTarget = async () => {
    let card = prepared.current
    if (!card) {
      card = await create.mutateAsync({ title: title.trim() || firstWords(description, t('newCard.untitled')), description: description.trim() || undefined, column: 'todo', parentId: parent?.id, dueAt })
      await update.mutateAsync({ id: card.id, toClarify: true })
      prepared.current = card
    }
    // La fenêtre reste ouverte jusqu'à la session : le lanceur y montre une erreur, et l'ouverture de la session la remplace.
    return { cardId: card.id, title: t('newCard.prepTitle', { number: card.number, title: card.title }), card: { number: card.number, title: card.title }, text: prepPrompt(card.number) }
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      launchRef.current?.()
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      width="content"
      title={<span className="flex items-center gap-1.5 text-sm font-normal text-ink-soft"><ProjectPip project={project} plain /> <span className="text-ink-faint">›</span> {t('newCard.title')}</span>}
    >
      <div className="flex flex-col gap-1 px-5 pt-1 pb-3" onKeyDown={onKeyDown}>
        <input
          autoFocus
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={t('newCard.titlePlaceholder')}
          aria-label={t('newCard.titleLabel')}
          className="w-full bg-transparent text-lg font-semibold text-ink outline-none placeholder:text-ink-faint"
        />
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder={t('newCard.descriptionPlaceholder')}
          aria-label={t('newCard.descriptionLabel')}
          rows={6}
          className="min-h-32 w-full resize-y bg-transparent text-sm leading-relaxed text-ink-soft outline-none placeholder:text-ink-faint"
        />
        {/* Les propriétés posées, une ligne chacune ; on en ajoute comme sur la page carte. */}
        {parent || dueAt !== null ? (
          <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 pt-1 text-sm">
            {parent ? (
              <>
                <dt className="text-xs text-ink-faint">{t('cards.property.parent')}</dt>
                <dd className="flex min-w-0 items-center gap-1.5 text-ink-soft"><span className="truncate"><span className="text-ink-faint">#{parent.number}</span> {parent.title}</span><Remove label={t('newCard.remove')} onClick={() => setParent(null)} /></dd>
              </>
            ) : null}
            {dueAt !== null ? (
              <>
                <dt className="text-xs text-ink-faint">{t('cards.property.due')}</dt>
                <dd className="flex items-center gap-1.5 text-ink-soft">{new Date(dueAt).toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'long' })}<Remove label={t('newCard.remove')} onClick={() => setDueAt(null)} /></dd>
              </>
            ) : null}
          </dl>
        ) : null}
        {parent && dueAt !== null ? null : (
          <div className="-ml-2 pt-1">
            <PropertyAdder projectId={project.id} draft={{ parent, dueAt, onParent: setParent, onDue: setDueAt }} trigger={<AddButton>{t('cards.property.add')}</AddButton>} />
          </div>
        )}
      </div>
      {/* Les réglages de la session de préparation, comme partout où l'on lance. */}
      <div className="border-t border-line px-5 py-3">
        <SessionLauncher
          project={project}
          hideText
          allowEmpty={Boolean(title.trim() || description.trim())}
          target={prepareTarget}
          launchRef={launchRef}
          submitLabel={<><Sparkles size={14} /> {t('newCard.prepare')} <kbd className="ml-1 text-micro text-ink-faint">⌘↵</kbd></>}
          extra={<Button size="sm" variant="ghost" disabled={!title.trim() || create.isPending} onClick={submit}>{t('newCard.createOnly')}</Button>}
        />
      </div>
    </Dialog>
  )
}

function Remove({ label, onClick }: { label: string; onClick: () => void }) {
  return <button type="button" aria-label={label} onClick={onClick} className="shrink-0 rounded p-0.5 text-ink-faint hover:bg-surface-high hover:text-ink"><X size={12} /></button>
}

/** Un titre provisoire tiré de la description, quand on n'en a pas écrit. */
function firstWords(text: string, fallback: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 77)}…` : line || fallback
}
