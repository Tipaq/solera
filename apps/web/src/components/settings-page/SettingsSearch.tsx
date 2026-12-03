import { X } from 'lucide-react'
import { useState } from 'react'
import { DialogClose, EmptyLine, IconButton, Modal } from '@solera/ui'
import { useTranslate } from '../../lib/i18n'
import { SearchLine } from '../SearchLine'
import { SuggestList } from '../SuggestList'
import { searchSettings } from './search'
import type { SettingItem } from './SettingRow'

/**
 * La recherche d'une page de réglages, à la demande (R-2) : une palette ouverte par la
 * loupe ou la touche `/`. ↑↓ choisissent, Entrée y va, Échap ferme ; choisir ferme la
 * palette et laisse la page amener le réglage au centre.
 */
export function SettingsSearch({
  open,
  onOpenChange,
  items,
  categoryLabel,
  onPick,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  items: SettingItem[]
  categoryLabel: (key: string) => string
  onPick: (item: SettingItem) => void
}) {
  const t = useTranslate()
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const results = searchSettings(items, query, categoryLabel)
  const typed = query.trim().length > 0

  const close = (next: boolean) => {
    if (!next) {
      setQuery('')
      setCursor(0)
    }
    onOpenChange(next)
  }
  const pick = (item: SettingItem) => {
    close(false)
    onPick(item)
  }

  return (
    <Modal
      open={open}
      onOpenChange={close}
      title={t('settingsPage.search.title')}
      aria-describedby={undefined}
      className="surface fixed top-[12vh] left-1/2 z-50 flex w-[min(32rem,calc(100vw-2rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-line shadow-pop"
    >
      <SearchLine
        autoFocus
        type="search"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value)
          setCursor(0)
        }}
        label={t('settingsPage.search.title')}
        onKeyDown={(event) => {
          // Sur le champ seulement : Entrée sur ✕ ferme, elle n'ouvre pas un résultat.
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            setCursor((value) => Math.min(value + 1, results.length - 1))
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            setCursor((value) => Math.max(value - 1, 0))
          } else if (event.key === 'Enter' && results[cursor]) {
            event.preventDefault()
            pick(results[cursor]!)
          }
        }}
        placeholder={t('settingsPage.search.placeholder')}
        trailing={
          <DialogClose asChild>
            <IconButton label={t('settingsPage.search.close')} size="sm">
              <X size={15} />
            </IconButton>
          </DialogClose>
        }
      />
      {!typed ? (
        <p className="px-4 py-3 text-xs text-ink-faint">{t('settingsPage.search.hint')}</p>
      ) : results.length === 0 ? (
        <EmptyLine className="justify-center px-4 py-6">{t('settingsPage.search.empty', { query: query.trim() })}</EmptyLine>
      ) : (
        <SuggestList
          variant="inline"
          items={results}
          active={cursor}
          itemKey={(item) => item.id}
          label={t('settingsPage.search.results')}
          className="max-h-80"
          onPick={pick}
          onHover={setCursor}
        >
          {(item) => (
            <>
              <span className="shrink-0 text-ink">{item.label}</span>
              <span className="min-w-0 truncate text-xs text-ink-faint">
                {categoryLabel(item.category)} › {item.group}
              </span>
            </>
          )}
        </SuggestList>
      )}
    </Modal>
  )
}
