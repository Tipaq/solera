import type { Decorator, Meta, StoryObj } from '@storybook/react-vite'
import { CardMilestoneFlag } from './CardMilestoneFlag'
import { CARDS, CURRENT, PROJECT_ID, SeededBoard } from './card-fixtures'

const withBoard: Decorator = (Story) => <SeededBoard><div className="w-72"><Story /></div></SeededBoard>

const meta = {
  title: "Composants d'application/CardMilestoneFlag",
  component: CardMilestoneFlag,
  decorators: [withBoard],
  parameters: {
    docs: {
      description: {
        component:
          "La case **« C'est un jalon »** des propriétés de la fiche (FLG-1) : cochée et grisée d'office quand la carte a des enfants, grisée quand elle est rangée dans un jalon, libre sinon. L'infobulle dit pourquoi ; au doigt, la raison s'écrit dessous.",
      },
    },
  },
  args: { card: CURRENT, projectId: PROJECT_ID },
} satisfies Meta<typeof CardMilestoneFlag>

export default meta
type Story = StoryObj<typeof meta>

/** Rangée dans un jalon : elle ne peut pas en être un. */
export const SousUneParente: Story = { name: 'Sous une parente' }

/** Une carte qui a des enfants est un jalon d'office. */
export const AvecDesEnfants: Story = {
  name: 'Avec des enfants',
  args: { card: CARDS.find((entry) => entry.children.length > 0)! },
}

/** Ni parente ni enfant : la case se coche. */
export const Libre: Story = {
  args: { card: { ...CURRENT, parent: null, children: [], milestone: false } },
}
