import type { CardColumn } from '@solera/protocol'
import { cx } from '@solera/ui'
import { columnDot, columnLabel } from './columns'

/** L'état d'une carte citée, sans le poids d'une pastille pleine dans une liste. `md` en tête d'une ligne ou d'une colonne. */
export function ColumnDot({ column, size = 'sm' }: { column: CardColumn; size?: 'sm' | 'md' }) {
  return <span title={columnLabel(column)} className={cx('shrink-0 rounded-full', size === 'sm' ? 'size-1.5' : 'size-2', columnDot(column))} />
}
