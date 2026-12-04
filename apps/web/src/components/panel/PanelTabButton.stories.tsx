import type { Meta, StoryObj } from '@storybook/react-vite'
import { FileCode, GitCompare, Search, Zap } from 'lucide-react'
import { useState } from 'react'
import { PanelTabButton } from './PanelTabButton'

const meta = {
  title: "Composants d'application/Onglet de panneau",
  parameters: {
    docs: {
      description: {
        component:
          "Un onglet de la rangée de vues d'un panneau droit, dans la bande du haut : une pastille qui se replie à son icône quand la rangée manque de place. Le décompte ne se replie jamais.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

function Row({ width }: { width: string }) {
  const [tab, setTab] = useState('files')
  return (
    <div className={`@container flex items-center gap-0.5 ${width}`}>
      <PanelTabButton icon={<FileCode size={15} />} label="Fichiers" active={tab === 'files'} onSelect={() => setTab('files')} />
      <PanelTabButton icon={<Search size={15} />} label="Recherche" active={tab === 'search'} onSelect={() => setTab('search')} />
      <PanelTabButton icon={<GitCompare size={15} />} label="Git" active={tab === 'git'} onSelect={() => setTab('git')} />
      <PanelTabButton icon={<Zap size={15} />} label="Actions" badge={2} badgeTone="caution" badgeLabel="Actions, 2 à relire" active={tab === 'actions'} onSelect={() => setTab('actions')} />
    </div>
  )
}

/** Assez de place : les noms sont écrits. */
export const Large: Story = { render: () => <Row width="w-[40rem]" /> }

/** Sous 38 rem, les noms tombent tous ensemble. */
export const Etroite: Story = { render: () => <Row width="w-[20rem]" /> }
