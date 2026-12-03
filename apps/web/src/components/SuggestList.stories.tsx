import type { Meta, StoryObj } from '@storybook/react-vite'
import { FileCode } from 'lucide-react'
import { useState } from 'react'
import { SuggestList } from './SuggestList'

const FILES = ['src/main.ts', 'src/lib/paths.ts', 'src/components/SuggestList.tsx', 'README.md']

const meta = {
  title: "Composants d'application/Liste de suggestions",
  parameters: {
    docs: {
      description: {
        component:
          "La liste qu'un champ propose sous ce qu'on tape : les sigles du composer, les cartes de l'écriture, les dépôts à cloner, l'ouverture rapide, la recherche des réglages. Le champ garde le clavier et le filtre ; la liste porte l'option active, son défilement et le choix à la souris sans voler le focus. `floating` se pose en surface au-dessus ou sous le champ, `inline` reste dans le cadre qui la porte.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

function Demo({ items, variant }: { items: string[]; variant?: 'floating' | 'inline' }) {
  const [active, setActive] = useState(0)
  return (
    <div className="w-[28rem]">
      <SuggestList
        items={items}
        active={active}
        itemKey={(path) => path}
        label="Fichiers"
        empty="Aucun fichier ne correspond."
        footer={variant === 'inline' ? undefined : '↑↓ choisir · Entrée joindre · Échap fermer'}
        variant={variant}
        onPick={() => {}}
        onHover={setActive}
      >
        {(path) => (
          <>
            <FileCode size={14} className="shrink-0 text-ink-faint" />
            <span className="min-w-0 flex-1 truncate font-mono text-meta">{path}</span>
          </>
        )}
      </SuggestList>
    </div>
  )
}

/** Flottante, avec sa ligne de raccourcis. */
export const Flottante: Story = { render: () => <Demo items={FILES} /> }

/** Dans le cadre d'une palette. */
export const EnLigne: Story = { render: () => <Demo items={FILES} variant="inline" /> }

/** Rien ne correspond. */
export const Vide: Story = { render: () => <Demo items={[]} /> }
