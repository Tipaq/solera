import type { Meta, StoryObj } from '@storybook/react-vite'
import { SeededBoard } from '../board/card-fixtures'
import { CardInfos } from './CardInfos'
import { DEMO_USAGE, demoNode, useDemoTree } from './card-page-fixtures'

const meta = {
  title: "Composants d'application/Page carte/Infos",
  parameters: {
    docs: {
      description: {
        component:
          "Le panneau Infos de la page carte (#352) : état, dates, parente, échéance, PR, branche, dernière activité, blocages, liens, jetons ; un crayon au survol ouvre le champ d'une propriété, « Ajouter une propriété » en pose une nouvelle, et les pièces jointes ferment le panneau.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

function Demo() {
  const tree = useDemoTree()
  return (
    <div className="w-96 border-l border-line bg-surface/50 px-4 pt-4">
      <CardInfos node={demoNode(tree, 27)} usage={DEMO_USAGE} treeOf={new Map()} />
    </div>
  )
}

export const Panneau: Story = { name: 'Une carte liée', render: () => <SeededBoard><Demo /></SeededBoard> }
