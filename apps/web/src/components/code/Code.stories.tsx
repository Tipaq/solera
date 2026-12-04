import type { Meta, StoryObj } from '@storybook/react-vite'
import { useState } from 'react'
import { GitBranch } from 'lucide-react'
import type { PullRequestBadgeState } from '@solera/protocol'
import {
  sortTrees,
  verdictOf,
  type BranchKind,
  type TreeFields,
  type TreeRow,
  type TreeSession,
} from '../../lib/code-model'
import { useTranslate } from '../../lib/i18n'
import { BaseLine } from './BaseLine'
import { CardRef } from './CardRef'
import { MilestoneChip, MilestoneTag } from './MilestoneChip'
import { PrBadge } from '../project/PrBadge'
import { ServiceMark } from './ServiceMark'
import { SessionStack } from './SessionStack'
import { TreeChip } from './TreeChip'
import { DriftSigns } from './DriftSigns'
import { WorktreeLine, WorktreeLineHeader } from './WorktreeLine'
import { BranchDot, VerdictDot, verdictLabel, verdictReason } from './VerdictDot'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const MB = 1024 * 1024
const NOW = Date.now()

const session = (id: string, tone: TreeSession['tone'], agent: TreeSession['agent'] = 'claude'): TreeSession => ({ id, title: `Session ${id}`, agent, tone })
const pr = (number: number, state: PullRequestBadgeState) => ({ number, url: `https://github.com/o/r/pull/${number}`, state })

function tree(key: string, over: Partial<TreeFields>): TreeRow {
  const fields: TreeFields = {
    key,
    root: false,
    id: key,
    name: key,
    branch: key,
    path: `.worktrees/${key}`,
    external: false,
    state: 'unmerged',
    sessions: [],
    anySessionId: null,
    card: null,
    pr: null,
    ahead: 2,
    behind: 1,
    uncommitted: 0,
    conflicts: false,
    unmergedCommits: true,
    sizeBytes: null,
    lastUsedAt: NOW - 2 * HOUR,
    ...over,
  }
  return { ...fields, ...verdictOf(fields, NOW) }
}

/** Un arbre par verdict, dans l'ordre d'affichage : celui du jeu de démo du prototype. */
const TREES: TreeRow[] = sortTrees([
  tree('root', { root: true, id: null, name: 'main', branch: 'main', state: 'root', uncommitted: 3, ahead: 0, behind: 0, sessions: [session('r', 'working')], sizeBytes: 1480 * MB }),
  tree('feat/906-compat-format', { state: 'dirty', uncommitted: 6, ahead: 4, sessions: [session('906', 'awaiting')], sizeBytes: 820 * MB }),
  tree('feat/907-vagues', { pr: pr(131, 'checks'), ahead: 7, behind: 0, uncommitted: 2, sessions: [session('907', 'working', 'codex')], sizeBytes: 760 * MB }),
  tree('feat/904-tiroir', { pr: pr(128, 'ready'), ahead: 5, behind: 2, sizeBytes: 690 * MB }),
  tree('fix/865-titre-tronque', { state: 'dirty', pr: pr(108, 'merged'), ahead: 0, behind: 40, uncommitted: 4, unmergedCommits: false }),
  tree('spike/terminal-wasm', { ahead: 3, behind: 58, uncommitted: 1, conflicts: true, lastUsedAt: NOW - 37 * DAY }),
  tree('essai-vite', { id: null, external: true, ahead: 1, behind: 3, lastUsedAt: NOW - 4 * DAY }),
  tree('feat/923-cycle', { state: 'empty', ahead: 0, behind: 0, unmergedCommits: false }),
  tree('feat/880-acces-distant', { state: 'merged', pr: pr(119, 'merged'), ahead: 0, behind: 14, unmergedCommits: false, sizeBytes: 1120 * MB }),
  tree('feat/850-ancienne', { state: 'missing', ahead: 0, behind: 0, unmergedCommits: false }),
])

function VerdictList() {
  const t = useTranslate()
  return (
    <ul className="flex flex-col gap-2">
      {TREES.map((row) => (
        <li key={row.key} className="flex min-w-0 items-start gap-2.5">
          <VerdictDot verdict={row.verdict} className="mt-1.5" />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="flex items-center gap-2">
              <span className="font-mono text-code text-ink">{row.branch}</span>
              <span className="text-xs font-medium text-ink-soft">{verdictLabel(t, row.verdict)}</span>
            </span>
            <span className="text-xs text-ink-soft">{verdictReason(t, row.reason)}</span>
          </span>
        </li>
      ))}
    </ul>
  )
}

function Branches() {
  const t = useTranslate()
  const kinds: BranchKind[] = ['pr', 'unmerged', 'remote', 'merged']
  return (
    <ul className="flex flex-col gap-2">
      {kinds.map((kind) => (
        <li key={kind} className="flex items-center gap-2.5">
          <BranchDot kind={kind} />
          <GitBranch size={13} className="text-ink-faint" />
          <span className="text-xs text-ink-soft">{t(`code.branchKind.${kind}`)}</span>
        </li>
      ))}
    </ul>
  )
}

function Chips() {
  const [active, setActive] = useState<string | null>(null)
  return (
    <div className="flex flex-wrap gap-2">
      {TREES.map((row) => (
        <TreeChip key={row.key} tree={row} active={active === row.key} onSelect={(key) => setActive((current) => (current === key ? null : key))} />
      ))}
    </div>
  )
}

const meta = {
  title: "Composants d'application/Code",
  parameters: {
    docs: {
      description: {
        component:
          "Les briques du modèle « Code » (`lib/code-model.ts`), partagées par l'Aperçu, Travail et le portefeuille : la couleur ne sert qu'au point d'état, la phrase reste à l'encre secondaire, et ce qui a l'air cliquable fait quelque chose.",
      },
    },
  },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

/** Les dix verdicts d'un arbre (T-10.1, T-10.2), dans l'ordre d'affichage. */
export const Verdicts: Story = {
  name: 'Verdicts',
  render: () => <VerdictList />,
}

/** Les quatre genres d'une branche sans arbre (T-10.3). */
export const GenresDeBranche: Story = {
  name: 'Genres de branche',
  render: () => <Branches />,
}

/** Les cinq états de PR (T-10.4), et le badge compact. */
export const Pr: Story = {
  name: 'PrBadge',
  render: () => (
    <div className="flex flex-col gap-2">
      {(['draft', 'checks', 'failing', 'ready', 'merged'] as const).map((state) => (
        <PrBadge key={state} pr={pr(120, state)} linked />
      ))}
      <PrBadge pr={{ number: 108, url: null, state: 'merged' }} compact />
    </div>
  ),
}

/** La dérive en signes : en colonne (zéros estompés), puis seuls les signes non nuls ; ↓ ambre au-delà du seuil. */
export const Derive: Story = {
  name: 'DriftSigns',
  render: () => (
    <div className="flex flex-col gap-2 text-xs text-ink-faint">
      <DriftSigns ahead={0} behind={0} zeros />
      <DriftSigns ahead={4} behind={1} zeros />
      <DriftSigns ahead={7} behind={6} dirty={2} />
      <DriftSigns ahead={3} behind={58} dirty={1} />
    </div>
  ),
}

/** Les sessions vivantes d'un arbre : tourne, t'attend, en erreur, et « +N » au-delà de trois. */
export const Sessions: Story = {
  name: 'SessionStack',
  render: () => (
    <div className="flex flex-col gap-3">
      <SessionStack projectId="p1" sessions={[session('a', 'working'), session('b', 'awaiting', 'codex'), session('c', 'broken', 'grok')]} />
      <SessionStack projectId="p1" sessions={[session('a', 'working'), session('b', 'working', 'codex'), session('c', 'awaiting'), session('d', 'working', 'opencode')]} />
    </div>
  ),
}

/** La ligne d'un worktree en densité pleine : les tableaux, en colonnes au-delà de `md`. */
export const LignePleine: Story = {
  name: 'WorktreeLine · full',
  render: () => (
    <div data-shot="worktree-line-full" className="flex flex-col gap-2">
      <WorktreeLineHeader />
      <ul className="flex flex-col md:divide-y md:divide-line">
        {TREES.map((row) => (
          <li key={row.key}>
            <WorktreeLine tree={row} density="full" projectId="p1" open={{ onClick: () => {} }} className="py-2.5" />
          </li>
        ))}
      </ul>
    </div>
  ),
}

/** La même, empilée : l'en-tête d'un couloir, et toute ligne pleine au téléphone. */
export const LigneEmpilee: Story = {
  name: 'WorktreeLine · full empilée',
  render: () => (
    <ul data-shot="worktree-line-stacked" className="flex max-w-2xl flex-col gap-2">
      {TREES.map((row) => (
        <li key={row.key} className="rounded-xl ring-1 ring-line">
          <WorktreeLine tree={row} density="full" layout="stacked" projectId="p1" open={{ onClick: () => {} }} className="px-3 py-2" />
        </li>
      ))}
    </ul>
  ),
}

/** La ligne compacte : l'index de Travail, le graphe et le code en cours de l'Aperçu. */
export const LigneCompacte: Story = {
  name: 'WorktreeLine · compact',
  render: () => (
    <ul data-shot="worktree-line-compact" className="flex w-96 flex-col gap-0.5">
      {TREES.map((row) => (
        <li key={row.key}>
          <WorktreeLine tree={row} density="compact" open={{ onClick: () => {} }} className="rounded-md px-2 py-1.5 hover:bg-surface-high/60" />
        </li>
      ))}
    </ul>
  ),
}

/** La puce d'arbre d'une ligne du fil : un clic la surligne, comme le filtre qu'elle pose. */
export const Puces: Story = {
  name: 'TreeChip',
  render: () => <Chips />,
}

/** La ligne de base (T-2.1, T-2.2) : la racine sur la base, puis sortie ailleurs avec du non commité. */
export const Base: Story = {
  name: 'BaseLine',
  render: () => {
    const root = (branch: string, uncommitted: number) => tree('root', { root: true, id: null, branch, state: 'root', uncommitted })
    return (
      <div className="flex flex-col gap-3">
        <BaseLine code={{ base: 'main', trees: [root('main', 0)] }} />
        <BaseLine code={{ base: 'main', trees: [root('feat/repointage', 3)] }} />
        <BaseLine code={{ base: 'main', trees: [root('feat/repointage', 1)] }} />
      </div>
    )
  },
}

/** « ⚑ Jalon #n » : un lien quand on sait où mener, une étiquette sinon. */
export const Jalon: Story = {
  name: 'MilestoneChip',
  render: () => (
    <div className="flex items-center gap-3">
      <MilestoneChip milestone={{ number: 901, title: 'Page projet v2' }} to="/p/p1/timeline" />
      <MilestoneChip milestone={{ number: 901, title: 'Page projet v2' }} />
    </div>
  ),
}

/** « ⚑ Jalon #n titre » : le jalon d'une ligne du fil « Par moment », en accent. */
export const JalonDuFil: Story = {
  name: 'MilestoneTag',
  render: () => (
    <div className="w-72">
      <MilestoneTag milestone={{ number: 164, title: 'Page projet v2 · 2 — Aperçu, Travail, Tableau' }} to="/p/p1/timeline/164" />
    </div>
  ),
}

/** La carte d'un arbre : « #n titre » ouvre sa fiche ; déduite du nom de la branche, elle le dit au survol. */
export const Carte: Story = {
  name: 'CardRef',
  render: () => (
    <div className="flex w-96 flex-col gap-2">
      <CardRef projectId="p1" card={{ id: 'k175', number: 175, title: 'Travail : onglet, barre, Par moment', milestone: { id: 'k164', number: 164, title: 'Page projet v2 · 2' }, source: 'session' }} />
      <CardRef projectId="p1" card={{ id: 'k181', number: 181, title: 'Tableau : vues Liste et Par geste', milestone: null, source: 'name' }} />
    </div>
  ),
}

/** « ⚡ :5173 » : le service qui sert un arbre, vers son détail dans Actions. */
export const Service: Story = {
  name: 'ServiceMark',
  render: () => (
    <div className="flex items-center gap-2">
      <ServiceMark projectId="p1" marks={[{ automationId: 'a-dev', label: 'Serveur de dev', port: 5173 }, { automationId: 'a-worker', label: 'Worker', port: null }]} />
    </div>
  ),
}
