import type { Meta, StoryObj } from '@storybook/react-vite'
import { SeededBoard } from '../../components/board/card-fixtures'
import { DEMO_USAGE, demoNode, useDemoTree } from '../../components/cards/card-page-fixtures'
import { CardPageView } from './CardPage'

const meta = {
  title: "Composants d'application/Page carte/Page",
  parameters: {
    layout: 'fullscreen',
    docs: {
      description: {
        component:
          "La page d'une carte (`/cartes/:id/:n`, #352) : le projet et les parentes au-dessus du titre modifiable, l'état, Valider quand la carte attend ta vérification, l'icône du panneau Infos et le ⋯ ; puis Sessions, Étapes, Description et Notes, et le panneau Infos à droite.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

function Demo({ number }: { number: number }) {
  const tree = useDemoTree()
  return (
    <div className="h-[48rem]">
      <CardPageView node={demoNode(tree, number)} tree={tree} usage={DEMO_USAGE} treeOf={new Map()} />
    </div>
  )
}

export const Feuille: Story = { name: 'Une carte', render: () => <SeededBoard><Demo number={27} /></SeededBoard> }

export const Mere: Story = { name: 'Une carte mère', render: () => <SeededBoard><Demo number={42} /></SeededBoard> }
