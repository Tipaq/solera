import type { Meta, StoryObj } from '@storybook/react-vite'
import type { TaskProgress, TaskState } from '../../lib/task-state'
import { DueText, StackBar, StateChip } from './TaskState'

const DAY = 86_400_000
const now = Date.now()
const STATES: TaskState[] = ['todo', 'clarify', 'in_progress', 'review', 'done']

const progress = (state: TaskState, done: number, total: number, byState: Partial<Record<TaskState, number>>, leaf = false): TaskProgress => ({
  state, done, total, leaf, byState: { todo: 0, clarify: 0, in_progress: 0, review: 0, done: 0, ...byState },
})

const meta = {
  title: "Composants d'application/État d'une carte",
  parameters: {
    docs: {
      description: {
        component:
          "Les repères d'une carte dans l'arbre des cartes (#352). `StateChip` : son état en mot, à l'encre de l'état. `StackBar` : l'avancement — une carte mère empile un segment par état de ses feuilles (terminé, à vérifier, en cours, à préciser ; « à faire » reste le fond), une feuille remplit sa part terminée. `DueText` : l'échéance en date relative, rouge et dite quand elle est passée. `STATE_BAR` donne le ton des segments et des points.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

/** Les cinq états. */
export const Etats: Story = {
  name: 'StateChip',
  render: () => (
    <div className="flex flex-wrap gap-2">
      {STATES.map((state) => <StateChip key={state} state={state} />)}
    </div>
  ),
}

/** Une mère, une feuille entamée, une carte sans sous-carte. */
export const Barres: Story = {
  name: 'StackBar',
  render: () => (
    <div className="flex w-64 flex-col gap-3">
      <StackBar progress={progress('in_progress', 4, 11, { done: 4, review: 1, in_progress: 3, clarify: 1, todo: 2 })} />
      <StackBar progress={progress('in_progress', 2, 5, {}, true)} />
      <StackBar progress={progress('review', 3, 3, {}, true)} />
      <StackBar progress={progress('todo', 0, 0, {}, true)} />
    </div>
  ),
}

/** À venir, puis passée. */
export const Echeances: Story = {
  name: 'DueText',
  render: () => (
    <div className="flex flex-col gap-2">
      <DueText dueAt={now + 3 * DAY} late={false} />
      <DueText dueAt={now - 2 * DAY} late />
    </div>
  ),
}
