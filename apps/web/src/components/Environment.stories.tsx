import { useState } from 'react'
import { environmentKey, MACHINE_ENVIRONMENT, type ExecutionEnvironment } from '@solera/protocol'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { AutonomousConfinementSelect, EnvironmentPill, EnvironmentSelect } from './Environment'

const ALL: ExecutionEnvironment[] = [
  MACHINE_ENVIRONMENT,
  { toolchain: 'machine', profile: 'workspace' },
  { toolchain: 'devcontainer', profile: 'open' },
  { toolchain: 'devcontainer', profile: 'workspace' },
]

const meta = {
  title: "Composants d'application/Environment",
  component: EnvironmentPill,
  parameters: {
    docs: {
      description: {
        component:
          "L'**environnement d'exécution** d'une session (ADR 0001) : où tournent son CLI et ses terminaux — l'hôte ou le dev container du projet — et s'ils y sont confinés. Deux axes indépendants, quatre combinaisons.\n\nLe projet en a un par défaut, choisi dans ses réglages ; une session en prend un à sa création, au brouillon, et le garde. La pastille de l'en-tête le rappelle.\n\nTant que seul l'hôte est lancé par le serveur, le sélecteur n'a qu'un choix : il reste affiché, désactivé, pour dire où la session tournera.",
      },
    },
  },
  args: { environment: MACHINE_ENVIRONMENT },
} satisfies Meta<typeof EnvironmentPill>

export default meta
type Story = StoryObj<typeof meta>

export const Pastille: Story = {}

export const LesQuatre: Story = {
  name: 'Les quatre pastilles',
  render: () => (
    <div className="flex flex-wrap gap-2">
      {ALL.map((environment) => (
        <EnvironmentPill key={environmentKey(environment)} environment={environment} />
      ))}
    </div>
  ),
}

function Choice({ choices }: { choices: ExecutionEnvironment[] }) {
  const [value, setValue] = useState(choices[0]!)
  return (
    <div className="w-80">
      <EnvironmentSelect value={value} choices={choices} onChange={setValue} />
    </div>
  )
}

/** Aujourd'hui : l'hôte seul, désactivé. */
export const SelecteurHoteSeul: Story = {
  name: 'Sélecteur, hôte seul',
  render: () => <Choice choices={[MACHINE_ENVIRONMENT]} />,
}

/** Demain, quand le dev container et le confinement seront lancés. */
export const SelecteurComplet: Story = {
  name: 'Sélecteur, tous les choix',
  render: () => <Choice choices={ALL} />,
}

/** Hors de l'hôte non confiné, la pastille mène à la ligne de son environnement dans Services. */
export const VersServices: Story = {
  name: 'Pastille, vers Services',
  args: {
    environment: { toolchain: 'devcontainer', profile: 'open' },
    to: '/services?environment=devcontainer%3Aprojet&session=conversation',
  },
}

function Autonomous({ inherited }: { inherited?: boolean }) {
  const [value, setValue] = useState<boolean | null>(inherited === undefined ? false : null)
  return (
    <div className="w-80">
      <AutonomousConfinementSelect value={value} inherited={inherited} onChange={setValue} />
    </div>
  )
}

/** Dans les réglages du projet : l'environnement du projet, ou confinées (#146). */
export const SessionsAutonomesProjet: Story = {
  name: 'Sessions autonomes, réglage du projet',
  render: () => <Autonomous />,
}

/** Au lancement d'une tâche ou d'un jalon : le réglage du projet en plus, choisi d'office. */
export const SessionsAutonomesLancement: Story = {
  name: 'Sessions autonomes, au lancement',
  render: () => <Autonomous inherited />,
}
