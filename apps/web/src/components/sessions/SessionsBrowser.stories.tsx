import type { Meta, StoryObj } from '@storybook/react-vite'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type { ConversationDto, ConversationStatus } from '@solera/protocol'
import { loadedStatus } from '../../lib/card-state'
import { queryKeys } from '../../lib/query-keys'
import { PROJECT, PROJECT_ID } from '../board/card-fixtures'
import { SessionsBrowser } from './SessionsBrowser'

const meta = {
  title: "Composants d'application/Liste des sessions",
  parameters: {
    docs: {
      description: {
        component:
          "L'onglet Sessions d'un projet (#352), et la même liste pour tous les projets : chercher, filtrer (t'attend, travaille, en erreur, sans carte, archivées), créer. Les sessions se rangent par état — ce qui t'attend, ce qui casse, ce qui travaille — puis le repos par âge, les archivées repliées. Le ⋯ d'une ligne : renommer, épingler, rattacher ou changer de carte, détacher, déplacer, archiver, supprimer.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

const HOUR = 60 * 60 * 1000
const now = Date.now()

function session(id: string, title: string, status: ConversationStatus, ago: number, extra: Partial<ConversationDto> = {}): ConversationDto {
  return {
    id, projectId: PROJECT_ID, title, status, agent: 'claude', card: null, scheduleId: null, pinned: false, archivedAt: null, isOwner: true,
    updatedAt: now - ago, createdAt: now - ago - HOUR, ...extra,
  } as unknown as ConversationDto
}

const card = (number: number, title: string) => ({ id: `card-${number}`, number, title, column: 'in_progress' }) as ConversationDto['card']

const SESSIONS: ConversationDto[] = [
  session('s1', 'Valider le schéma des cartes', 'awaiting_input', 0.2 * HOUR, { card: card(12, 'Schéma') }),
  session('s2', 'Migration des sous-tâches', 'running', 0.5 * HOUR, { card: card(14, 'Sous-cartes'), agent: 'codex' }),
  session('s3', 'Build cassé sur main', 'error', 2 * HOUR),
  session('s4', 'Revue de la PR #333', 'idle', 20 * HOUR, { pinned: true, card: card(9, 'Accueil') }),
  session('s5', 'Questions sur le déploiement', 'idle', 3 * 24 * HOUR),
  session('s6', 'Ancienne exploration', 'idle', 12 * 24 * HOUR),
  session('s7', 'Prototype abandonné', 'idle', 30 * 24 * HOUR, { archivedAt: now - 20 * 24 * HOUR }),
]

function Seeded({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  useState(() => {
    client.setQueryData(queryKeys.conversations.everywhere, SESSIONS)
    client.setQueryData(queryKeys.projects.all, [PROJECT])
    return null
  })
  return <>{children}</>
}

/** Les sessions d'un projet, par groupe. */
export const UnProjet: Story = {
  name: 'Un projet',
  render: () => (
    <Seeded>
      <SessionsBrowser project={PROJECT} statusOf={loadedStatus} />
    </Seeded>
  ),
}

/** Pour tous les projets : le projet sur chaque ligne. */
export const TousLesProjets: Story = {
  name: 'Tous les projets',
  render: () => (
    <Seeded>
      <SessionsBrowser project="all" statusOf={loadedStatus} />
    </Seeded>
  ),
}
