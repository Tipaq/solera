import type { Meta, StoryObj } from '@storybook/react-vite'
import type { DevcontainerTrustDto } from '@solera/protocol'
import type { ComponentProps } from 'react'
import { DevcontainerTrust } from './DevcontainerTrust'

const TRUST: DevcontainerTrustDto = {
  hash: 'a'.repeat(64),
  files: ['.devcontainer/devcontainer.json', '.devcontainer/Dockerfile', 'docker-compose.yml'],
  hostEntries: [
    { key: 'initializeCommand', value: '"./scripts/prepare-host.sh"' },
    { key: 'runArgs', value: '["--privileged","--network=host"]' },
  ],
  trusted: false,
  trustedHash: null,
  trustedBy: null,
  trustedAt: null,
}

/** Dans la largeur d'une rangée des réglages. */
function Demo(props: ComponentProps<typeof DevcontainerTrust>) {
  return (
    <div className="max-w-[36rem] text-sm">
      <DevcontainerTrust {...props} />
    </div>
  )
}

const meta = {
  title: "Composants d'application/Réglages › Confiance du dev container",
  component: Demo,
  args: { trust: TRUST, onTrust: () => undefined },
  parameters: {
    docs: {
      description: {
        component:
          "Avant le premier démarrage du dev container d'un dépôt, et après chaque changement de ses fichiers : la liste de ce que l'empreinte couvre, ce qui s'exécute sur l'hôte ou l'ouvre, et le bouton du propriétaire. Une fois la confiance donnée, une ligne discrète.",
      },
    },
  },
} satisfies Meta<typeof Demo>

export default meta
type Story = StoryObj<typeof meta>

export const Demandee: Story = { name: 'Première demande' }
export const Changee: Story = { name: 'Fichiers changés', args: { trust: { ...TRUST, trustedHash: 'b'.repeat(64), trustedBy: 'Tim' } } }
export const Refusee: Story = {
  name: 'Changée pendant la lecture',
  args: { error: 'The devcontainer.json or a file it uses changed since you read it: review it again.' },
}
export const Accordee: Story = { name: 'Accordée', args: { trust: { ...TRUST, trusted: true, trustedHash: TRUST.hash, trustedBy: 'Tim' } } }
