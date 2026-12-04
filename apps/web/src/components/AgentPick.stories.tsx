import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import type { AgentKind } from '@solera/protocol'
import { AgentPick } from './AgentPick'

function Pick({ as }: { as: 'segments' | 'list' | 'select' }) {
  const [agent, setAgent] = useState<AgentKind>('claude')
  return (
    <div className="max-w-md">
      <AgentPick as={as} label="CLI" agent={agent} onChange={setAgent} className="flex flex-wrap" />
    </div>
  )
}

const meta = {
  title: "Composants d'application/AgentPick",
  component: Pick,
  args: { as: 'segments' },
  parameters: {
    docs: {
      description: {
        component:
          "Le choix d'un CLI, le même partout : en segments dans les réglages du projet et l'éditeur d'action, en liste dans les réglages du compte, en liste déroulante dans le lancement d'un jalon.",
      },
    },
  },
} satisfies Meta<typeof Pick>

export default meta
type Story = StoryObj<typeof meta>

export const Segments: Story = {}
export const Liste: Story = { args: { as: 'list' } }
export const Deroulante: Story = { name: 'Liste déroulante', args: { as: 'select' } }
