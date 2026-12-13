import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { ConversationDto } from '@solera/protocol'
import { queryKeys } from '../../lib/query-keys'
import { SESSIONS_LIST_DEFAULTS, setSessionsListPrefs, type SessionsListPrefs } from '../../lib/sessions-list'
import { CARDS, CURRENT, PROJECT, SeededBoard } from '../board/card-fixtures'
import { SessionsList } from './SessionsList'

/**
 * Les sessions du board de démonstration : deux sur #27 (sous #42), une sur #57, une sur
 * #1, deux sans carte, une sans projet, une épinglée. La carte #1 est épinglée.
 */
const MINUTE = 60_000
const now = Date.now()
const cardOf = (number: number) => {
  const card = CARDS.find((entry) => entry.number === number)!
  return { id: card.id, number: card.number, title: card.title, column: card.column }
}
function conversation(id: string, title: string, ago: number, extra: Partial<ConversationDto> = {}): ConversationDto {
  return {
    id, projectId: PROJECT.id, title, agent: 'claude', status: 'idle', archivedAt: null, isOwner: true, pinned: false,
    scheduleId: null, card: null, worktreeGone: false, createdAt: now - ago * MINUTE, updatedAt: now - ago * MINUTE, lastNotableSeq: 0,
    ...extra,
  } as unknown as ConversationDto
}
const CONVERSATIONS: ConversationDto[] = [
  conversation('c-here', 'Onglet projet du panneau', 2, { status: 'running', card: cardOf(CURRENT.number) }),
  conversation('c-old', 'Card display dans le right panel', 600, { card: cardOf(CURRENT.number) }),
  conversation('c-57', 'Lot 4 : trois dettes', 90, { status: 'awaiting_input', card: cardOf(57) }),
  conversation('c-1', 'Jetons générés', 30, { card: cardOf(1) }),
  conversation('c-loose', 'Pourquoi le build est lent', 12),
  conversation('c-loose2', 'Relire la note de version', 240),
  conversation('c-free', 'Une question sur Tailwind 4', 45, { projectId: null }),
  conversation('c-pin', 'Suivi de la migration', 300, { pinned: true }),
]
const SEEDED_CARDS = CARDS.map((card) => (card.number === 1 ? { ...card, pinned: true } : card))

function Seeded({ prefs, children }: { prefs: Partial<SessionsListPrefs>; children: ReactNode }) {
  useState(() => {
    setSessionsListPrefs({ ...SESSIONS_LIST_DEFAULTS, ...prefs })
    return null
  })
  return (
    <SeededBoard>
      <SeededCards>
        {/* La colonne : sa largeur, et le bloc qui défile que la liste mesure. */}
        <div data-sidebar-scroll className="surface h-[40rem] w-64 overflow-y-auto border border-line">{children}</div>
      </SeededCards>
    </SeededBoard>
  )
}

/** La carte #1 épinglée, posée par-dessus le board de démonstration. */
function SeededCards({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  useState(() => {
    client.setQueryData(queryKeys.cards.ofProject(PROJECT.id), SEEDED_CARDS)
    return null
  })
  return <>{children}</>
}

const meta = {
  title: "Composants d'application/SessionsList",
  component: SessionsList,
  parameters: {
    docs: {
      description: {
        component:
          "La liste « Sessions » de la colonne de gauche, sous l'Activité : les **Épinglées** (sessions et cartes), puis le périmètre (⇕ « Tous les projets » ou un projet seul) et le menu de réglage — regrouper par projet, cartes (non, par carte, en arbre, cartes seules), statut, dernière activité, planifiées, tri, nombre affiché. Les réglages se retiennent sur le poste. Les projets se réordonnent en glissant leur en-tête.",
      },
    },
  },
  args: { conversations: CONVERSATIONS, projects: [PROJECT], onNavigate: () => {} },
} satisfies Meta<typeof SessionsList>

export default meta
type Story = StoryObj<typeof meta>

/** Le défaut : tous les projets, rangés par carte. */
export const ParCarte: Story = {
  name: 'Par carte',
  render: (args) => <Seeded prefs={{}}><SessionsList {...args} /></Seeded>,
}

/** L'arbre des cartes : #27 sous sa mère #42, le filet vertical sous chaque chevron. */
export const EnArbre: Story = {
  name: 'En arbre',
  render: (args) => <Seeded prefs={{ cards: 'tree' }}><SessionsList {...args} /></Seeded>,
}

/** Les cartes ouvertes seules, sans les sessions. */
export const CartesSeules: Story = {
  name: 'Cartes seules',
  render: (args) => <Seeded prefs={{ cards: 'only' }}><SessionsList {...args} /></Seeded>,
}

/** Sans regroupement : une liste à plat, la plus récente en tête. */
export const APlat: Story = {
  name: 'À plat',
  render: (args) => <Seeded prefs={{ byProject: false }}><SessionsList {...args} /></Seeded>,
}

/** Un projet seul : son nom ouvre sa page, + au survol, pas d'en-tête de projet. */
export const ProjetSeul: Story = {
  name: 'Projet seul',
  render: (args) => <Seeded prefs={{ focus: PROJECT.id }}><SessionsList {...args} /></Seeded>,
}
