import type { Meta, StoryObj } from '@storybook/react-vite'
import { SeededBoard } from '../board/card-fixtures'
import { CardSteps } from './CardSteps'
import { demoNode, useDemoTree } from './card-page-fixtures'

const meta = {
  title: "Composants d'application/Page carte/Étapes",
  parameters: {
    docs: {
      description: {
        component:
          "La section Étapes de la page carte (#352) : chaque étape est une sous-carte, un nœud du graphe de vagues (ELK). Le compte et la barre, « + Étape » qui ajoute sur place, « Lancer » qui ouvre l'aperçu du pilotage (ou ses gestes quand il tourne), et le ⋯ d'une étape : marquer terminée, attend…, n'attend plus.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

function Demo({ number }: { number: number }) {
  const tree = useDemoTree()
  return <CardSteps node={demoNode(tree, number)} index={tree.index} statusOf={tree.statusOf} usageOf={() => '12 k jetons · 3 h approx.'} />
}

/** Une carte mère et ses deux étapes. */
export const Graphe: Story = { name: 'Carte mère', render: () => <SeededBoard><Demo number={42} /></SeededBoard> }

/** Une carte seule : pas d'étape, « + Étape » seul. */
export const Seule: Story = { name: 'Sans étape', render: () => <SeededBoard><Demo number={40} /></SeededBoard> }
