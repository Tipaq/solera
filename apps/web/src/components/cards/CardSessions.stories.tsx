import type { Meta, StoryObj } from '@storybook/react-vite'
import { SeededBoard } from '../board/card-fixtures'
import { CardSessions } from './CardSessions'
import { DEMO_USAGE, demoNode, useDemoTree } from './card-page-fixtures'

const meta = {
  title: "Composants d'application/Page carte/Sessions",
  parameters: {
    docs: {
      description: {
        component:
          "La section Sessions de la page carte (#352) : une ligne par session (titre, question en attente, état, activité en direct, jetons et ancienneté) et « Nouvelle session », qui ouvre le lanceur sur place avec ses départs Orchestrer, Préparer ou Réaliser.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

function Demo({ number }: { number: number }) {
  const tree = useDemoTree()
  return (
    <div className="max-w-3xl">
      <CardSessions node={demoNode(tree, number)} index={tree.index} statusOf={tree.statusOf} usage={DEMO_USAGE} />
    </div>
  )
}

/** Deux sessions, dont une au travail. */
export const Lignes: Story = { name: 'Deux sessions', render: () => <SeededBoard><Demo number={27} /></SeededBoard> }

/** Aucune session encore. */
export const Vide: Story = { name: 'Aucune session', render: () => <SeededBoard><Demo number={40} /></SeededBoard> }
