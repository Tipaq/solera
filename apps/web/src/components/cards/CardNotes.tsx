import { ChevronDown, ChevronRight } from 'lucide-react'
import { useState } from 'react'
import type { CardNoteDto } from '@solera/protocol'
import { EmptyLine } from '@solera/ui'
import { Markdown } from '../chat/Markdown'
import { locale, useTranslate } from '../../lib/i18n'

const PAGE = 5

/**
 * Les notes d'une carte (#352), la plus récente d'abord, chacune repliée sur son auteur
 * et sa première ligne ; le reste au clic. Cinq d'abord, puis par cinq.
 */
export function CardNotes({ notes }: { notes: readonly CardNoteDto[] }) {
  const t = useTranslate()
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-base font-semibold text-ink">{t('cardPage.notes.title')} <span className="font-normal text-ink-faint tabular-nums">{notes.length}</span></h2>
      <NoteList notes={notes} />
    </section>
  )
}

function NoteList({ notes }: { notes: readonly CardNoteDto[] }) {
  const t = useTranslate()
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [limit, setLimit] = useState(PAGE)
  if (!notes.length) return <EmptyLine className="px-0">{t('cardPage.notes.none')}</EmptyLine>
  const ordered = notes.slice().reverse()
  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  return (
    <div className="flex flex-col gap-1.5">
      {ordered.slice(0, limit).map((note) => {
        const isOpen = open.has(note.id)
        const first = note.body.split('\n').find((line) => line.trim()) ?? ''
        return (
          <article key={note.id} className="border-l-2 border-line hover:border-accent/50">
            <button type="button" aria-expanded={isOpen} onClick={() => toggle(note.id)} className="flex w-full min-w-0 items-start gap-2 px-3 py-2 text-left">
              {isOpen ? <ChevronDown size={13} className="mt-0.5 shrink-0 text-ink-faint" /> : <ChevronRight size={13} className="mt-0.5 shrink-0 text-ink-faint" />}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-xs text-ink-faint">
                  {note.author.kind === 'agent' ? note.author.conversationTitle : t('cardPage.notes.you')} · {new Date(note.createdAt).toLocaleDateString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                </span>
                {isOpen ? null : <span className="truncate text-sm text-ink-soft">{first.replace(/[*`#>]/g, '')}</span>}
              </span>
            </button>
            {isOpen ? <div className="px-3 pb-2 pl-8 text-sm text-ink-soft"><Markdown text={note.body} /></div> : null}
          </article>
        )
      })}
      {ordered.length > limit ? (
        <span className="flex gap-3 text-xs">
          <button type="button" onClick={() => setLimit(limit + PAGE)} className="text-accent hover:underline">{t('cardPage.notes.more')}</button>
          <button type="button" onClick={() => setLimit(ordered.length)} className="text-ink-faint hover:text-ink hover:underline">{t('cardPage.notes.all', { count: ordered.length })}</button>
        </span>
      ) : null}
    </div>
  )
}
