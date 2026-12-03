import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import type { PickerEntry } from '../../lib/composer-tokens'
import { MentionPicker, TokenPicker } from './ComposerSuggestions'

const meta = {
  title: "Composants d'application/Suggestions du composer",
  parameters: {
    docs: {
      description: {
        component:
          'Les listes que le composer propose sous le sigle en cours de saisie : `/` et `$` (`TokenPicker`), `@` (`MentionPicker`), `@@` (`SessionPicker`), `#` (`CardPicker`). Toutes passent par `SuggestList`.',
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

const ENTRIES = [
  { name: 'review', summary: 'Relire la branche courante' },
  { name: 'compact', hint: '[consigne]', summary: 'Résumer la conversation' },
] as PickerEntry[]

/** Les commandes après `/`. */
export const Commandes: Story = {
  render: function Render() {
    const [active, setActive] = useState(0)
    return (
      <div className="w-[28rem]">
        <TokenPicker sigil="/" entries={ENTRIES} active={active} label="Commandes" emptyLabel="Aucune commande." onPick={() => {}} onHover={setActive} />
      </div>
    )
  },
}

/** Aucun fichier ne correspond au `@`. */
export const FichiersVide: Story = {
  render: () => (
    <div className="w-[28rem]">
      <MentionPicker files={[]} active={0} loading={false} onPick={() => {}} onHover={() => {}} />
    </div>
  ),
}
