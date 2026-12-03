import type { Meta, StoryObj } from '@storybook/react-vite'
import { PanelStatusIcon } from '@solera/ui'
import type { SessionState } from '../../lib/session-state'
import { AgentIcon } from '../AgentIcon'
import { SessionStateDot, SessionStateWord, sessionPulses, sessionTone } from './SessionState'

const STATES: SessionState[] = ['working', 'awaiting', 'broken', 'unread', 'review', 'done']

const meta = {
  title: "Composants d'application/État d'une session",
  component: SessionStateDot,
  parameters: {
    docs: {
      description: {
        component:
          "Le mot, le point et le ton de chaque état d'une session : la seule table, que la colonne, l'Activité, `/sessions`, les panneaux, la fiche de carte et les tiroirs partagent.\n\n« À relire » est vert, comme une carte « à vérifier ». Une session interrompue est rouge, comme une erreur, mais garde son mot.",
      },
    },
  },
  args: { state: 'working' },
} satisfies Meta<typeof SessionStateDot>

export default meta
type Story = StoryObj<typeof meta>

/** Chaque état en point, en mot, et en point d'icône de panneau. */
export const Table: Story = {
  render: () => (
    <ul className="flex flex-col gap-2 text-sm">
      {STATES.map((state) => (
        <li key={state} className="flex items-center gap-3">
          <SessionStateDot state={state} />
          <SessionStateDot state={state} size="md" labelled={false} />
          <PanelStatusIcon icon={<AgentIcon agent="claude" size={14} decorative />} dot={sessionTone(state)} pulse={sessionPulses(state)} />
          <SessionStateWord state={state} className="text-xs" />
        </li>
      ))}
      <li className="flex items-center gap-3">
        <SessionStateDot state="broken" status="interrupted" />
        <SessionStateDot state="broken" status="interrupted" size="md" labelled={false} />
        <PanelStatusIcon icon={<AgentIcon agent="claude" size={14} decorative />} dot={sessionTone('broken')} />
        <SessionStateWord state="broken" status="interrupted" className="text-xs" />
      </li>
    </ul>
  ),
}
