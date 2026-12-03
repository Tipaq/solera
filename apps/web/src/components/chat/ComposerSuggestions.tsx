import { FileCode, SquareKanban, Terminal } from 'lucide-react'
import type { CardLinkDto, ConversationDto, FileMatchDto } from '@solera/protocol'
import type { PickerEntry } from '../../lib/composer-tokens'
import { relativeDate } from '../../lib/dates'
import { useTranslate } from '../../lib/i18n'
import { AgentIcon } from '../AgentIcon'
import { columnLabel } from '../board/columns'
import { SuggestList } from '../SuggestList'

/**
 * Les listes que le composer propose sous le sigle en cours de saisie.
 *
 * Posées au-dessus de la zone de saisie et non en dessous : sur téléphone, le clavier
 * virtuel occupe tout le bas de l'écran et une liste sous le champ serait invisible.
 */

interface PickerProps<T> {
  active: number
  onPick: (item: T) => void
  onHover: (index: number) => void
}

const PLACE = 'mb-1.5'

/** `/` pour les commandes du CLI, `$` pour ses compétences. */
export function TokenPicker({
  sigil,
  entries,
  label,
  emptyLabel,
  ...rest
}: PickerProps<PickerEntry> & { sigil: string; entries: PickerEntry[]; label: string; emptyLabel: string }) {
  return (
    <SuggestList items={entries} itemKey={(entry) => entry.name} label={label} empty={emptyLabel} className={PLACE} {...rest}>
      {(entry) => (
        <>
          <Terminal size={14} className="shrink-0 text-ink-faint" />
          <span className="shrink-0 font-mono">
            {sigil}
            {entry.name}
          </span>
          {entry.hint ? <span className="shrink-0 font-mono text-meta text-ink-faint">{entry.hint}</span> : null}
          <span className="min-w-0 flex-1 truncate text-right text-meta text-ink-faint">{entry.summary}</span>
        </>
      )}
    </SuggestList>
  )
}

/**
 * Les sessions après un `@@`. Une session archivée y figure quand la recherche la
 * trouve : c'est souvent elle qu'on veut citer, une fois le travail rangé.
 */
export function SessionPicker({
  sessions,
  loading,
  ...rest
}: PickerProps<ConversationDto> & { sessions: ConversationDto[]; loading: boolean }) {
  const t = useTranslate()
  return (
    <SuggestList
      items={sessions}
      itemKey={(session) => session.id}
      label={t('sessionRef.picker')}
      empty={t(loading ? 'sessionRef.loading' : 'sessionRef.empty')}
      className={PLACE}
      {...rest}
    >
      {(session) => (
        <>
          <span className="shrink-0 text-ink-faint"><AgentIcon agent={session.agent} /></span>
          <span className="min-w-0 flex-1 truncate">{session.title}</span>
          <span className="shrink-0 text-meta text-ink-faint">
            {session.archivedAt !== null ? `${t('sessionRef.archived')} · ` : ''}
            {relativeDate(session.updatedAt)}
          </span>
        </>
      )}
    </SuggestList>
  )
}

/** Les cartes après un `#`. */
export function CardPicker({
  cards,
  loading,
  ...rest
}: PickerProps<CardLinkDto> & { cards: CardLinkDto[]; loading: boolean }) {
  const t = useTranslate()
  return (
    <SuggestList
      items={cards}
      itemKey={(card) => card.id}
      label={t('card.picker.aria')}
      empty={loading ? null : t('card.picker.empty')}
      className={PLACE}
      {...rest}
    >
      {(card) => (
        <>
          <SquareKanban size={14} className="shrink-0 text-ink-faint" />
          <span className="shrink-0 text-ink-faint">#{card.number}</span>
          <span className="min-w-0 flex-1 truncate">{card.title}</span>
          <span className="shrink-0 text-meta text-ink-faint">{columnLabel(card.column)}</span>
        </>
      )}
    </SuggestList>
  )
}

/** Les fichiers après un `@`. */
export function MentionPicker({
  files,
  loading,
  ...rest
}: PickerProps<FileMatchDto> & { files: FileMatchDto[]; loading: boolean }) {
  const t = useTranslate()
  return (
    <SuggestList
      items={files}
      itemKey={(file) => file.path}
      label={t('mention.picker.aria')}
      empty={loading ? null : t('mention.picker.empty')}
      className={PLACE}
      {...rest}
    >
      {(file) => (
        <>
          <FileCode size={14} className="shrink-0 text-ink-faint" />
          <span className="shrink-0">{file.name}</span>
          <span className="min-w-0 flex-1 truncate text-right font-mono text-meta text-ink-faint">{file.path}</span>
        </>
      )}
    </SuggestList>
  )
}
