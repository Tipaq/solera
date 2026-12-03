import { useState } from 'react'
import { CARD_COLUMNS, type CardColumn, type CardDto } from '@solera/protocol'
import { useCreateCard } from '../../lib/cards'
import { useCardDraft } from '../../lib/card-drafts'
import { useCurrentUser } from '../../lib/session'
import { useTranslate } from '../../lib/i18n'
import { Button, Dialog, DialogBody, DialogFooter, Select } from '@solera/ui'
import { CardEditor } from './CardEditor'
import { columnLabel } from './columns'

export function NewCardDialog({ projectId, open, onClose, onCreated, column: initialColumn = 'todo' }: {
  projectId: string; open: boolean; onClose: () => void; onCreated: (card: CardDto) => void
  /** Colonne présélectionnée, quand on crée depuis l'en-tête de l'une d'elles. */
  column?: CardColumn
}) {
  const t = useTranslate()
  const { data: user } = useCurrentUser()
  const { draft, setDraft, acknowledge } = useCardDraft(user?.id ?? '', `new:${projectId}`)
  const value = draft ?? { title: '', description: '' }
  const [column, setColumn] = useState<CardColumn>(initialColumn)
  const create = useCreateCard(projectId)
  const submit = () => {
    if (!value.title.trim() || create.isPending) return
    create.mutate({ ...value, title: value.title.trim(), column }, { onSuccess: (card) => { acknowledge(value); onCreated(card) } })
  }
  return <Dialog open={open} onOpenChange={(next) => { if (!next) onClose() }} title={t('board.create.title')} dismissible={!create.isPending}>
    <form className="flex min-h-0 flex-col" onSubmit={(event) => { event.preventDefault(); submit() }}>
      <DialogBody className="gap-5">
        <CardEditor {...value} onChange={setDraft} disabled={create.isPending} />
        <Select label={t('board.card.column')} value={column} onChange={setColumn} options={CARD_COLUMNS.map((value) => ({ value, label: columnLabel(value) }))} />
        <p className="text-xs text-ink-faint">{t('board.create.filesHint')}</p>
        {create.isError ? <p role="alert" className="text-sm text-critical">{t('board.card.saveError')}</p> : null}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={create.isPending} onClick={onClose}>{t('board.card.cancel')}</Button>
        <Button type="submit" disabled={!value.title.trim() || create.isPending}>{t(create.isPending ? 'board.card.saving' : 'board.create.submit')}</Button>
      </DialogFooter>
    </form>
  </Dialog>
}
