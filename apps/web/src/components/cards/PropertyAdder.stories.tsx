import type { Meta, StoryObj } from '@storybook/react-vite'
import { CURRENT, PROJECT_ID, SeededBoard } from '../board/card-fixtures'
import { AddButton, PropertyAdder } from './PropertyAdder'

const meta = {
  title: "Composants d'application/PropertyAdder",
  parameters: {
    docs: {
      description: {
        component:
          "Ajouter une propriété à une carte en un seul popover, comme Linear (#352) : on choisit la propriété (parente, échéance, attend, débloque, liée à, doublon de), puis, sans changer de fenêtre, la carte par la recherche ou la date par ses raccourcis. Le choix s'enregistre aussitôt et ferme. Une propriété à valeur unique déjà posée ne s'y propose plus. Le déclencheur est `AddButton`, le « + Ajouter … » du bas des Infos, le même pour une propriété et un fichier.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

/** Le bas des Infos d'une carte : ajouter une propriété, ou un fichier. */
export const Infos: Story = {
  name: 'Ajouter une propriété',
  render: () => (
    <SeededBoard>
      <div className="flex flex-col items-start gap-1">
        <PropertyAdder card={CURRENT} projectId={PROJECT_ID} trigger={<AddButton>Ajouter une propriété</AddButton>} />
        <AddButton>Ajouter un fichier</AddButton>
      </div>
    </SeededBoard>
  ),
}
