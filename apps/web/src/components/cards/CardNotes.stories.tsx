import type { Meta, StoryObj } from '@storybook/react-vite'
import type { CardNoteDto } from '@solera/protocol'
import { CardNotes } from './CardNotes'

const meta = {
  title: "Composants d'application/Page carte/Notes",
  component: CardNotes,
  parameters: {
    docs: {
      description: {
        component: "Les notes d'une carte (#352), la plus récente d'abord, chacune repliée sur son auteur et sa première ligne. Cinq d'abord, puis « Afficher plus ».",
      },
    },
  },
} satisfies Meta<typeof CardNotes>

export default meta
type Story = StoryObj<typeof meta>

const at = Date.UTC(2026, 11, 13, 9, 0)
const note = (index: number, body: string, agent = true): CardNoteDto => ({
  id: `n${index}`,
  createdAt: at + index * 3_600_000,
  body,
  author: agent ? { kind: 'agent', agent: 'claude', conversationId: null, conversationTitle: `Session ${index}` } : { kind: 'user', name: 'Tim' },
})

export const Repliees: Story = {
  name: 'Repliées',
  args: {
    notes: [
      note(1, 'Carte ouverte par le découpage de cette session, validé dans le fil.'),
      note(2, "L'activité réelle d'une session vient de #452 : `activityLine(useLiveActivity(id))`.\n\nElle remplace `fakeActivity`."),
      note(3, 'À reprendre après la fusion de #450.', false),
      ...[4, 5, 6, 7].map((index) => note(index, `Étape ${index} faite.`)),
    ],
  },
}

export const Vide: Story = { name: 'Aucune note', args: { notes: [] } }
