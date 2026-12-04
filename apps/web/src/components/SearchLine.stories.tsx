import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconButton } from '@solera/ui'
import { X } from 'lucide-react'
import { useState } from 'react'
import { SearchLine } from './SearchLine'

const meta = {
  title: "Composants d'application/Ligne de recherche",
  parameters: {
    docs: {
      description: {
        component:
          "Le champ qui ouvre une palette ou un sélecteur : la palette de commandes, le rangement d'un fil, le choix d'une carte, la recherche des réglages, la recherche dans le fil. Une ligne filetée en bas, pas une entrée de formulaire : pour celle-ci, `Field icon hideLabel`.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

function Demo({ dense = false }: { dense?: boolean }) {
  const [query, setQuery] = useState('')
  return (
    <div className="surface w-[28rem] rounded-xl border border-line">
      <SearchLine
        dense={dense}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        label="Rechercher"
        placeholder="Chercher ou lancer une commande…"
        trailing={
          <IconButton size="sm" label="Fermer">
            <X size={14} />
          </IconButton>
        }
      />
      <p className="p-3 text-sm text-ink-faint">Les résultats viennent ici.</p>
    </div>
  )
}

/** En tête d'une palette, 48 px. */
export const Palette: Story = { render: () => <Demo /> }

/** Dans un popover ou collée au fil, 36 px. */
export const Dense: Story = { render: () => <Demo dense /> }
