import { Download, FileText, Paperclip, Plus, Trash2, Upload } from 'lucide-react'
import { useRef, useState, type DragEvent, type ReactNode } from 'react'
import { MAX_ATTACHMENT_BYTES } from '@solera/protocol'
import { formatBytes } from '../../lib/format'
import { useCardAttachments } from '../../lib/card-attachments'
import { useTranslate } from '../../lib/i18n'
import { Button, IconButton, cx } from '@solera/ui'

export function CardAttachments({ cardId, projectId, compact = false, footer, addButton }: {
  cardId: string
  projectId: string
  /** PROTOTYPE JETABLE (#352) : titre seulement s'il y a des fichiers, le dépôt au glisser, l'ajout en bas. */
  compact?: boolean
  /** PROTOTYPE (#352) : ce qui précède le bouton d'ajout dans la rangée du bas. */
  footer?: ReactNode
  /** PROTOTYPE (#352) : le bouton d'ajout de la rangée du bas. */
  addButton?: (open: () => void, pending: boolean) => ReactNode
}) {
  const t = useTranslate()
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const { files, upload, remove } = useCardAttachments(cardId, projectId)
  const add = (selected: File[]) => {
    if (!selected.length || upload.isPending) return
    setErrors([])
    upload.mutate(selected, {
      // Le repli d'envoi nomme déjà le fichier ; une erreur du serveur ne le fait pas toujours.
      onSuccess: (failed) =>
        setErrors(failed.map(({ name, message }) =>
          message?.includes(name) ? message : `${name} : ${message ?? t('board.files.error')}`)),
    })
  }
  const drop = {
    onDragOver: (event: DragEvent) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setOver(true) } },
    onDragLeave: (event: DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setOver(false) },
    onDrop: (event: DragEvent) => { event.preventDefault(); setOver(false); add(Array.from(event.dataTransfer.files)) },
  }
  return (
    // Compacte, toute la section reçoit le dépôt : vide, elle n'a plus de zone à elle.
    <section {...(compact ? drop : {})} className="flex flex-col gap-3" aria-label={t('board.files.title')}>
      {compact && !files.data?.length ? null : <div className="flex flex-wrap items-center gap-2">
        {compact ? null : <Paperclip size={13} className="text-ink-faint" aria-hidden />}
        <h3 className={compact ? 'flex-1 text-base font-semibold text-ink' : 'flex-1 text-xs font-medium tracking-wide text-ink-faint uppercase'}>{t('board.files.title')}</h3>
        {compact ? null : (
          <Button size="sm" variant="ghost" icon={<Plus size={14} />} disabled={upload.isPending} onClick={() => input.current?.click()}>{t('board.files.add')}</Button>
        )}
      </div>}
      {compact ? null : <p className="text-xs leading-relaxed text-ink-faint">{t('board.files.hint', { max: Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024) })}</p>}
      <input ref={input} type="file" multiple className="hidden" aria-label={t('board.files.add')}
        onChange={(event) => { add(Array.from(event.target.files ?? [])); event.target.value = '' }} />
      <div {...(compact ? {} : drop)}
        className={cx(compact && !over ? '' : 'rounded-xl border border-dashed p-3 transition-colors', over ? 'border-accent bg-accent-wash' : 'border-line')}>
        {files.data?.length ? <ul className="flex flex-col gap-2">
          {files.data.map((file) => <li key={file.id} className="flex items-center gap-3 rounded-lg border border-line bg-sunken p-2">
            <a href={`/api/attachments/${file.id}`} target="_blank" rel="noreferrer" className="flex min-w-0 flex-1 items-center gap-3 text-sm hover:text-accent">
              {file.inlineImage ? <img src={`/api/attachments/${file.id}`} alt="" className="size-12 shrink-0 rounded-md object-cover" /> : <FileText size={22} className="mx-3 shrink-0 text-ink-faint" />}
              <span className="min-w-0"><span className="block truncate">{file.filename}</span><span className="block text-xs text-ink-faint">{formatBytes(file.sizeBytes)}</span></span>
              <Download size={14} className="ml-auto shrink-0 text-ink-faint" />
            </a>
            <IconButton label={t('board.files.remove', { name: file.filename })} size="sm" disabled={remove.isPending}
              onClick={() => { if (confirm(t('board.files.removeConfirm', { name: file.filename }))) remove.mutate(file.id) }}><Trash2 size={14} /></IconButton>
          </li>)}
        </ul> : null}
        {compact && !over ? (files.data?.length || !upload.isPending ? null : <p className="text-sm text-ink-faint">{t('board.files.uploading')}</p>) : <button type="button" disabled={upload.isPending} onClick={() => input.current?.click()}
          className="flex min-h-16 w-full items-center justify-center gap-2 rounded-lg px-3 py-4 text-sm text-ink-faint hover:bg-surface-high hover:text-ink">
          <Upload size={16} />{t(upload.isPending ? 'board.files.uploading' : 'board.files.drop')}
        </button>}
      </div>
      {files.isError ? <div role="alert" className="text-sm text-critical">{t('board.files.loadError')} <button onClick={() => void files.refetch()} className="underline">{t('agent.install.retry')}</button></div> : null}
      {errors.map((error) => <p key={error} role="alert" className="text-sm text-critical">{error}</p>)}
      {remove.isError ? <p role="alert" className="text-sm text-critical">{t('board.files.error')}</p> : null}
      {compact ? <div className="-ml-2 flex flex-wrap items-center gap-1">{footer}{addButton?.(() => input.current?.click(), upload.isPending)}</div> : null}
    </section>
  )
}
