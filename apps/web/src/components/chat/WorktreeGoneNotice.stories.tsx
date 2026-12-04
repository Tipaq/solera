import type { Meta, StoryObj } from '@storybook/react-vite'
import { WorktreeGoneMark, WorktreeGoneNotice } from './WorktreeGoneNotice'

const meta = {
  title: "Composants d'application/WorktreeGoneNotice",
  component: WorktreeGoneNotice,
  parameters: {
    docs: {
      description: {
        component:
          "Ce qui s'affiche au-dessus du composer quand le worktree d'une conversation a disparu, le plus souvent libéré après la fusion de sa branche.\n\nRien n'est en panne : le prochain message le recrée au même endroit, sur une branche de suite. D'où une ligne sans encadré ni teinte ; seule sa marque est caution, comme partout où un worktree a disparu. **Continuer à la racine** et **Archiver** restent, en gestes discrets. Une seconde ligne, discrète, dit avant le clic si le CLI garde sa session à la racine (Claude, Codex) ou repart sur une neuve (opencode, grok).",
      },
    },
  },
  args: {
    agent: 'claude',
    canAct: true,
    pending: false,
    onArchive: () => {},
    onContinue: () => {},
  },
} satisfies Meta<typeof WorktreeGoneNotice>

export default meta
type Story = StoryObj<typeof meta>

/** Claude reprend sa session depuis la racine. */
export const Claude: Story = {}

/** opencode ne la reprend pas : le bandeau le dit avant le geste. */
export const SessionNeuve: Story = {
  name: 'Session neuve',
  args: { agent: 'opencode' },
}

/** Un fil partagé, lu par quelqu'un d'autre que son propriétaire : l'état, sans les gestes. */
export const Lecteur: Story = {
  args: { canAct: false },
}

/** Le geste a échoué : la raison s'affiche sous la ligne, et les boutons restent là. */
export const Erreur: Story = {
  args: { error: 'Cette conversation a encore son worktree.' },
}

/** La marque seule, telle que la colonne et l'aperçu d'une session la posent après le titre. */
export const Marque: Story = {
  render: () => (
    <span className="flex items-center gap-2 text-xs text-ink">
      feat/12-export-pdf <WorktreeGoneMark />
    </span>
  ),
}
