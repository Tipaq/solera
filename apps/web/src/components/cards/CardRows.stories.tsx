import type { Meta, StoryObj } from '@storybook/react-vite'
import { useMemo } from 'react'
import { CARDS, PROJECT, SeededBoard } from '../board/card-fixtures'
import { buildCardTree, indexTree } from '../../lib/card-tree'
import { loadedStatus } from '../../lib/card-state'
import { CardGroup, CardRows } from './CardRows'
import { useCardStatus } from './card-status'

const meta = {
  title: "Composants d'application/Lignes de cartes",
  parameters: {
    docs: {
      description: {
        component:
          "L'onglet Cartes d'un projet (#352) : une ligne par carte de premier niveau, rangées par état. Chaque ligne porte un bord d'état (teinté pour ce qui t'attend, travaille ou est en erreur), le titre et le numéro, l'état en trois mots (`useCardStatus`), la barre d'avancement, au plus un geste (`ActionLink`) et le ⋯ : ouvrir, nouvelle session, changer d'état, supprimer. Une carte mère se déplie sur ses sous-cartes.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

function Rows() {
  const roots = useMemo(
    () => buildCardTree({ projects: [PROJECT], cards: CARDS.map((card) => ({ ...card, project: PROJECT })), inbox: [], statusOf: loadedStatus, pullRequests: {}, showDone: true }),
    [],
  )
  const index = useMemo(() => indexTree(roots), [roots])
  const statusLine = useCardStatus(index, loadedStatus)
  const cards = roots[0]?.children ?? []
  return (
    <div className="flex max-w-3xl flex-col gap-2">
      {(['in_progress', 'review', 'clarify', 'todo', 'done'] as const).map((state) => {
        const nodes = cards.filter((node) => node.state === state)
        return nodes.length ? (
          <CardGroup key={state} title={state} count={nodes.length} startOpen>
            <CardRows nodes={nodes} statusOf={loadedStatus} statusLine={statusLine} />
          </CardGroup>
        ) : null
      })}
    </div>
  )
}

/** Les groupes par état, chacun déplié. */
export const Groupes: Story = {
  name: 'Groupes par état',
  render: () => (
    <SeededBoard>
      <Rows />
    </SeededBoard>
  ),
}
