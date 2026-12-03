import type { Meta, StoryObj } from '@storybook/react-vite'
import type { ArtifactDto } from '@solera/protocol'
import { ArtifactCard } from './ArtifactBlock'

const PDF: ArtifactDto = {
  id: 'cv-3',
  filename: 'cv-tim.pdf',
  mimeType: 'application/pdf',
  sizeBytes: 182_400,
  caption: 'Le CV mis à jour, avec la mission Solera en tête.',
  createdAt: 0,
  version: 3,
  url: '/catalogue/cv-tim.pdf',
}

const meta = {
  title: "Composants d'application/ArtifactCard",
  component: ArtifactCard,
  parameters: {
    docs: {
      description: {
        component:
          "Un fichier que l'agent a livré par `share_artifact`, dans le fil.\n\nToute la carte ouvre l'aperçu dans le panneau ; enregistrer télécharge partout, partager n'apparaît que là où l'appareil sait partager des fichiers.",
      },
    },
  },
  render: (args) => (
    <div className="w-full max-w-xl">
      <ArtifactCard {...args} />
    </div>
  ),
  args: { artifact: PDF, onOpen: () => undefined },
} satisfies Meta<typeof ArtifactCard>

export default meta
type Story = StoryObj<typeof meta>

/** Un PDF avec sa légende. */
export const Pdf: Story = {}

/** Sans légende, un nom long qui se tronque. */
export const NomLong: Story = {
  args: {
    artifact: { ...PDF, caption: null, filename: 'rapport-trimestriel-des-environnements-kubernetes-2026-t4-version-finale.html', mimeType: 'text/html' },
  },
}

/** Trois versions du même nom : le sélecteur montre la dernière en premier. */
export const Versions: Story = {
  args: {
    versions: [1, 2, 3].map((version) => ({ ...PDF, id: `cv-${version}`, version })),
    onPickVersion: () => undefined,
  },
}
