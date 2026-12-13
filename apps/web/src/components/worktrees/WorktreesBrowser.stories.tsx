import type { Meta, StoryObj } from '@storybook/react-vite'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import type { PortfolioPullRequestsDto, ProjectDto, WorktreeStatusDto, WorktreeStatusListDto } from '@solera/protocol'
import { loadedStatus } from '../../lib/card-state'
import { queryKeys } from '../../lib/query-keys'
import { PROJECT, PROJECT_ID } from '../board/card-fixtures'
import { WorktreesBrowser } from './WorktreesBrowser'

const meta = {
  title: "Composants d'application/Liste des worktrees",
  parameters: {
    docs: {
      description: {
        component:
          "L'onglet Worktrees d'un projet (#352) : chercher une branche ou une carte, filtrer (non commité, hors base, PR ouverte, à nettoyer). Les arbres se rangent par ce qui demande de l'attention : le non commité, les commits hors base, les introuvables, puis les neufs, sans premier commit, et les livrés, repliés. La ligne dit l'état git, la session active, la carte et la PR ; le ⋯ : reprendre, nouvelle session dans l'arbre, ouvrir la carte ou la PR, nettoyer un arbre livré, après une confirmation ; le serveur refuse si l'arbre a bougé depuis.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj

const HOUR = 60 * 60 * 1000
const now = Date.now()
const GIT_PROJECT = { ...PROJECT, git: { branch: 'main' } } as unknown as ProjectDto

function tree(branch: string, extra: Partial<WorktreeStatusDto> = {}): WorktreeStatusDto {
  return {
    id: `wt-${branch}`, name: branch, path: `/srv/solera/.worktrees/${branch}`, branch, external: false, state: 'unmerged', ahead: 0, behind: 0, modified: 0, untracked: 0,
    conflicts: false, unmergedCommits: false, mergedPullRequest: null, head: 'abc1234', lastCommitAt: now - HOUR, lastEditAt: null, conversations: [], sizeBytes: null,
    card: null, cardSource: null, ...extra,
  } as WorktreeStatusDto
}

const TREES: WorktreeStatusDto[] = [
  tree('feat/12-schema', { state: 'dirty', modified: 3, untracked: 1, ahead: 2, unmergedCommits: true, card: { id: 'card-12', number: 12 }, conversations: [{ id: 's1', link: 'worktree' }] }),
  tree('feat/14-sous-cartes', { ahead: 4, behind: 2, unmergedCommits: true, card: { id: 'card-14', number: 14 } }),
  tree('feat/15-conflit', { ahead: 1, unmergedCommits: true, conflicts: true }),
  tree('feat/9-accueil', { state: 'merged', card: { id: 'card-9', number: 9 }, lastCommitAt: now - 48 * HOUR }),
  tree('feat/16-neuf', { state: 'empty', card: { id: 'card-16', number: 16 } }),
  tree('essai', { state: 'missing', id: null }),
]

const LIST = { base: 'main', computedAt: now, fresh: true, worktrees: TREES, branches: [] } as unknown as WorktreeStatusListDto
const PRS: PortfolioPullRequestsDto = {
  projects: {
    [PROJECT_ID]: {
      available: true,
      fetchedAt: now,
      pullRequests: [{ number: 41, url: 'https://github.com/Tipaq/solera/pull/41', title: 'Sous-cartes', branch: 'feat/14-sous-cartes', base: 'main', state: 'ready', checks: { passed: 4, pending: 0, failed: [] }, review: null, updatedAt: now }],
    },
  },
}

function Seeded({ children }: { children: ReactNode }) {
  const client = useQueryClient()
  useState(() => {
    client.setQueryData(queryKeys.worktreeStatus.ofProject(PROJECT_ID), LIST)
    client.setQueryData(queryKeys.pullRequests.all, PRS)
    client.setQueryData(queryKeys.conversations.everywhere, [{ id: 's1', status: 'running' }])
    return null
  })
  return <>{children}</>
}

/** Les arbres d'un projet, par état git ; la carte #9 est close. */
export const Groupes: Story = {
  name: 'Groupes par état',
  render: () => (
    <Seeded>
      <WorktreesBrowser project={GIT_PROJECT} statusOf={loadedStatus} closedCards={new Set(['card-9'])} />
    </Seeded>
  ),
}
