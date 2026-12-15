import type { Meta, StoryObj } from '@storybook/react-vite'
import { EnvironmentStartup } from './EnvironmentStartup'

const NOW = Date.now()

const meta = {
  title: "Composants d'application/EnvironmentStartup",
  component: EnvironmentStartup,
  parameters: {
    docs: {
      description: {
        component:
          "Le démarrage de l'environnement d'une session, dans le fil : le pod ou le conteneur du projet, celui d'une session confinée, puis le CLI de l'agent et son lancement.\n\nUne ligne par étape, qui se coche avec sa durée et se déplie sur ce qu'elle a écrit. L'étape en cours montre sa dernière ligne et le temps qui passe ; celle qui échoue, sa raison. Un démarrage où rien ne démarre (pod déjà prêt, CLI en cache) ne s'affiche pas.",
      },
    },
  },
  render: (args) => (
    <div className="w-full max-w-xl">
      <EnvironmentStartup {...args} />
    </div>
  ),
  args: {
    item: {
      kind: 'startup',
      id: 'startup-1',
      status: 'running',
      steps: [
        { scope: 'project', step: 'image', status: 'done', detail: 'pulled', startedAt: NOW - 52_000, durationMs: 41_200, output: 'Unable to find image node:22 locally\n22: Pulling from library/node' },
        { scope: 'project', step: 'container', status: 'done', detail: 'created', startedAt: NOW - 10_800, durationMs: 1_300 },
        {
          scope: 'project',
          step: 'lifecycle',
          status: 'running',
          detail: 'postCreateCommand',
          startedAt: NOW - 9_500,
          line: 'added 312 packages in 9s',
        },
      ],
    },
  },
} satisfies Meta<typeof EnvironmentStartup>

export default meta
type Story = StoryObj<typeof meta>

/** Le conteneur du projet démarre : ses commandes de cycle de vie tournent. */
export const EnCours: Story = { name: 'En cours' }

/** Un pod du cluster, prêt, et l'agent lancé. */
export const Termine: Story = {
  name: 'Terminé',
  args: {
    item: {
      kind: 'startup',
      id: 'startup-2',
      status: 'done',
      steps: [
        { scope: 'project', step: 'pod', status: 'done', detail: 'created', startedAt: NOW - 30_000, durationMs: 400 },
        { scope: 'project', step: 'image', status: 'done', detail: 'present', startedAt: NOW - 29_600, durationMs: 6_100, output: 'ContainerCreating' },
        { scope: 'project', step: 'checks', status: 'done', startedAt: NOW - 23_500, durationMs: 900 },
        { scope: 'project', step: 'cli', status: 'done', startedAt: NOW - 22_600, durationMs: 12_400 },
        { scope: 'session', step: 'agent', status: 'done', startedAt: NOW - 10_200, durationMs: 2_300 },
      ],
    },
  },
}

/** Une session confinée : le conteneur du projet, puis le sien, dont la copie des services échoue. */
export const Echec: Story = {
  name: 'Échec',
  args: {
    item: {
      kind: 'startup',
      id: 'startup-3',
      status: 'failed',
      steps: [
        { scope: 'project', step: 'image', status: 'done', detail: 'present', startedAt: NOW - 8_000, durationMs: 300 },
        { scope: 'project', step: 'container', status: 'done', detail: 'reused', startedAt: NOW - 7_700, durationMs: 1_100 },
        { scope: 'project', step: 'cli', status: 'done', startedAt: NOW - 6_600, durationMs: 200 },
        {
          scope: 'session',
          step: 'services',
          status: 'failed',
          startedAt: NOW - 6_400,
          durationMs: 5_900,
          output: 'Starting a copy of the docker-compose services for this session: db',
          message: 'A copied docker-compose service would open the host (privileged). Run this session unconfined.',
        },
      ],
    },
  },
}
