import type { Meta, StoryObj } from '@storybook/react-vite'
import { Badge } from '@solera/ui'
import { Fact, FactList } from './Facts'

const meta = {
  title: "Composants d'application/Liste de faits",
  component: FactList,
  parameters: {
    docs: {
      description: {
        component:
          "Des paires « intitulé : valeur » en deux colonnes : le tiroir d'un arbre, l'installation et le compte d'un CLI. `aligned` fixe la colonne des intitulés à 8 rem.",
      },
    },
  },
  args: { children: null },
} satisfies Meta<typeof FactList>

export default meta
type Story = StoryObj<typeof meta>

const facts = (
  <>
    <Fact label="État">
      <Badge tone="positive">Prêt</Badge>
    </Fact>
    <Fact label="Version">2.1.4</Fact>
    <Fact label="Chemin">/home/tim/.local/bin/claude</Fact>
  </>
)

/** La colonne des intitulés au plus long. */
export const Auto: Story = { render: () => <FactList>{facts}</FactList> }

/** La colonne des intitulés fixée à 8 rem. */
export const Alignee: Story = { render: () => <FactList layout="aligned">{facts}</FactList> }
