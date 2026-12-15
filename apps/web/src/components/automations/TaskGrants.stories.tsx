import type { Meta, StoryObj } from '@storybook/react-vite'
import { TaskGrantList } from './TaskGrants'
import { NOW } from './automation-fixtures'

const HOUR = 3_600_000
const ignore = () => {}

const meta = {
  title: "Composants d'application/Actions/Accords d'une tâche",
  component: TaskGrantList,
  args: {
    timeZone: 'Europe/Paris',
    revoking: null,
    onRevoke: ignore,
    grants: [
      { id: 'g1', toolName: 'Bash', match: 'pnpm test', grantedBy: 'tim', grantedAt: NOW - 48 * HOUR, conversationId: 'c1' },
      { id: 'g2', toolName: 'Edit', match: '/repo/CHANGELOG.md', grantedBy: 'tim', grantedAt: NOW - 3 * HOUR, conversationId: 'c2' },
      { id: 'g3', toolName: 'mcp__github__list_pull_requests', match: null, grantedBy: 'tim', grantedAt: NOW - HOUR, conversationId: null },
    ],
  },
  parameters: {
    docs: {
      description: {
        component:
          "Les « Toujours pour cette tâche » donnés pendant les tirs d'une tâche planifiée (#689), rejoués aux suivants : l'outil, sa cible exacte, la date, et la révocation d'un clic.",
      },
    },
  },
} satisfies Meta<typeof TaskGrantList>

export default meta
type Story = StoryObj<typeof meta>

export const Accords: Story = {}

export const Aucun: Story = { args: { grants: [] } }

export const RevocationEnCours: Story = { args: { revoking: 'g1' } }
