import type { Meta, StoryObj } from '@storybook/react-vite'
import { FolderPlus } from 'lucide-react'
import type { ProjectDto } from '@solera/protocol'
import { CARDS } from './board/card-fixtures'
import { CardPickerDialog } from './cards/CardPickerDialog'
import { ProjectPickerDialog } from './ArrangeConversation'
import { PickerRow } from './PickerDialog'

const project = (id: string, name: string, color: string) =>
  ({ id, name, color, image: null, archivedAt: null }) as unknown as ProjectDto

const PROJECTS = [
  project('solera', 'Solera', 'oklch(0.6 0.16 150)'),
  project('ds', 'solera-ds', 'oklch(0.62 0.14 260)'),
  project('site', 'Le site', 'oklch(0.66 0.15 40)'),
]

const meta = {
  title: "Composants d'application/PickerDialog",
  parameters: {
    docs: {
      description: {
        component:
          "Choisir une chose dans une liste (#352) : un titre, un champ de recherche, la liste qui y répond, un repère à droite de chaque ligne, et des gestes de repli dessous. Plein écran au téléphone, fenêtre de 28 rem au-dessus. Le sélecteur de projet du rangement d'une session et celui de carte (`CardPickerDialog`, titre ou « #numéro ») en sont deux usages.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

/** Les projets, avec un geste de repli sous la liste. */
export const Projet: Story = {
  name: 'Projet',
  render: () => (
    <ProjectPickerDialog
      title="Ranger dans un projet"
      projects={PROJECTS}
      open
      onOpenChange={() => undefined}
      onPick={() => undefined}
      footer={<PickerRow icon={<FolderPlus size={14} />} onClick={() => undefined}>Nouveau projet…</PickerRow>}
    />
  ),
}

/** Les cartes ouvertes d'un projet, leur numéro en repère. */
export const Carte: Story = {
  name: 'Carte',
  render: () => (
    <CardPickerDialog
      title="Rattacher à une carte"
      cards={CARDS.filter((card) => card.column !== 'done' && card.column !== 'abandoned')}
      withIcon
      open
      onOpenChange={() => undefined}
      onPick={() => undefined}
    />
  ),
}

/** Rien ne répond : la ligne vide le dit. */
export const Vide: Story = {
  name: 'Aucun résultat',
  render: () => (
    <CardPickerDialog title="#27 attend…" cards={[]} open onOpenChange={() => undefined} onPick={() => undefined} placeholder="Chercher une sous-carte, #numéro…" empty="Aucune autre sous-carte." />
  ),
}
