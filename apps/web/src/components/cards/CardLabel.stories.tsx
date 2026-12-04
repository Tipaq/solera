import type { Meta, StoryObj } from '@storybook/react-vite'
import { CardLabel } from './CardLabel'

const meta = {
  title: "Composants d'application/CardLabel",
  component: CardLabel,
  parameters: {
    docs: {
      description: {
        component:
          "« #n titre » : le libellé d'une carte citée en ligne, sans geste. Le numéro à l'encre pâle, à la taille du texte autour ; sur une ligne, le titre se tronque et le numéro reste. La référence qui ouvre la fiche, c'est `CardRef`, qui l'emballe.",
      },
    },
  },
  args: { number: 372, title: 'Web : CardRef pour les références « #n titre » en ligne' },
} satisfies Meta<typeof CardLabel>

export default meta
type Story = StoryObj<typeof meta>

/** Sur une ligne, dans une colonne étroite : le titre se tronque, le numéro reste. */
export const UneLigne: Story = {
  render: (args) => (
    <div className="flex w-64 flex-col gap-2 text-sm text-ink">
      <CardLabel {...args} />
      <CardLabel {...args} className="text-xs text-ink-soft" />
      <CardLabel {...args} titleClassName="text-ink-faint line-through" />
    </div>
  ),
}

/** `wrap` : le titre passe à la ligne, ou le parent le coupe. */
export const EnLigne: Story = {
  render: (args) => (
    <div className="flex w-64 flex-col gap-3">
      <CardLabel {...args} wrap className="text-sm font-medium text-ink" />
      <CardLabel {...args} wrap className="line-clamp-2 text-sm text-ink" />
    </div>
  ),
}
