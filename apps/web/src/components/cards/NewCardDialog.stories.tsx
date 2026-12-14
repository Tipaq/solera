import type { Meta, StoryObj } from '@storybook/react-vite'
import { PROJECT, SeededBoard } from '../board/card-fixtures'
import { NewCardDialog } from './NewCardDialog'

const meta = {
  title: "Composants d'application/Nouvelle carte",
  parameters: {
    docs: {
      description: {
        component:
          "Créer une carte comme dans Linear (#352) : un titre en gros, une description dessous, les propriétés par le popover de `PropertyAdder`. Préparer est le chemin par défaut (⌘↵) : la carte part « à préciser » et une session s'ouvre dessus, réglée par le lanceur de session (CLI, modèle, compte, environnement, dossier). « Créer sans préparer » reste à côté, pour ce qui est déjà net.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

/** La fenêtre ouverte, vide. */
export const Ouverte: Story = {
  name: 'Fenêtre ouverte',
  render: () => (
    <SeededBoard>
      <NewCardDialog project={PROJECT} open onOpenChange={() => {}} />
    </SeededBoard>
  ),
}
