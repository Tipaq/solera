import { Sparkles, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { uuidv4 } from '../../lib/uuid'
import { useNavigate } from 'react-router-dom'
import type { AgentKind, CardLinkDto, ProjectDto } from '@solera/protocol'
import { Button, Dialog, cx } from '@solera/ui'
import { AGENT_LABELS, AgentIcon } from '../../components/AgentIcon'
import { EnvironmentPill } from '../../components/Environment'
import { useAllConversations, useCreateConversation } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { useProjectEnvironments } from '../../lib/projects'
import { inheritedConfigFor, useUserSettings } from '../../lib/user-settings'
import { lastUsedAccount, useReadyAccounts, withSoleraAccount } from '../DraftConversationPage'
import { ProjectPip } from '../../components/places/ProjectPip'
import { useCreateCard, useUpdateCard } from '../../lib/cards'
import { newSessionHref } from '../../lib/hrefs'
import { AddButton, PropertyAdder } from './PropertyAdder'

/*
 * PROTOTYPE JETABLE (#352) — créer une carte comme dans Linear : une fenêtre, un titre en
 * gros, une description dessous, les propriétés ajoutées comme sur la page carte.
 *
 * Préparer est le chemin par défaut (⌘↵) : une carte lancée floue devra de toute façon
 * être précisée, autant que ce soit tout de suite. Elle part « à préciser » et une session
 * s'ouvre dessus, son premier message pré-rempli. Créer sans préparer reste à côté, pour
 * ce qui est déjà net.
 */

export function NewCardDialog({ project, open, onOpenChange }: { project: ProjectDto; open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate()
  const create = useCreateCard(project.id)
  const update = useUpdateCard(project.id)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [parent, setParent] = useState<CardLinkDto | null>(null)
  const [dueAt, setDueAt] = useState<number | null>(null)
  const [custom, setCustom] = useState(false)

  const reset = () => {
    setTitle('')
    setDescription('')
    setParent(null)
    setDueAt(null)
  }
  const close = (next: boolean) => {
    onOpenChange(next)
    if (!next) reset()
  }

  const submit = () => {
    if (!title.trim() || create.isPending) return
    create.mutate(
      { title: title.trim(), description: description.trim() || undefined, column: 'todo', parentId: parent?.id, dueAt },
      {
        onSuccess: (card) => {
          close(false)
          navigate(`/cartes/${project.id}/${card.number}`)
        },
      },
    )
  }

  /*
    Les options de la session de préparation : celles par défaut de la personne, comme un
    brouillon sans retouche — le CLI de son dernier fil dans ce projet, sa configuration
    héritée (compte, puis projet), son dernier compte, l'environnement par défaut du
    projet, à la racine (une préparation lit, elle n'écrit pas de code).
  */
  const { data: conversations } = useAllConversations()
  const { data: userSettings } = useUserSettings()
  const { data: environments } = useProjectEnvironments(project.id)
  const readyAccounts = useReadyAccounts()
  const agent: AgentKind = conversations?.find((entry) => entry.projectId === project.id)?.agent ?? 'claude'
  const config = useMemo(
    () => withSoleraAccount(inheritedConfigFor(agent, userSettings, project), readyAccounts[agent], lastUsedAccount(conversations, agent)),
    [agent, userSettings, project, readyAccounts, conversations],
  )
  const launch = useCreateConversation(project.id)
  const prepPrompt = (number: number) =>
    `Prépare la carte #${number} : lis-la avec ses parentes et le code qu'elle touche, puis grille-moi par tours jusqu'à ce qu'elle soit claire. Réécris au fur et à mesure son titre, sa description et ses sous-tâches ; propose un découpage en sous-cartes si elle est trop grosse ; et ramène-la en « à faire » quand elle est prête.`

  /** L'idée floue : la carte part « à préciser », une session la met au clair, lancée d'office. */
  const prepare = () => {
    const text = [title.trim(), description.trim()].filter(Boolean).join('\n\n')
    if (!text || create.isPending) return
    create.mutate(
      { title: title.trim() || firstWords(description), description: description.trim() || undefined, column: 'todo', parentId: parent?.id, dueAt },
      {
        onSuccess: (card) => {
          update.mutate({ id: card.id, toClarify: true })
          if (custom) {
            // Les options à la main : le brouillon complet, message pré-rempli.
            close(false)
            return navigate(newSessionHref(project.id, { card: card.id, prompt: prepPrompt(card.number) }))
          }
          launch.mutate(
            {
              agent,
              config,
              worktreeId: null,
              cardId: card.id,
              title: `Préparer #${card.number} ${card.title}`,
              firstMessage: { clientMessageId: uuidv4(), text: prepPrompt(card.number), attachmentIds: [], mentions: [], skills: [] },
            },
            {
              onSuccess: (created) => {
                close(false)
                navigate(conversationPath({ id: created.id, projectId: project.id }))
              },
            },
          )
        },
      },
    )
  }

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      prepare()
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={close}
      width="content"
      title={<span className="flex items-center gap-1.5 text-sm font-normal text-ink-soft"><ProjectPip project={project} plain /> <span className="text-ink-faint">›</span> Nouvelle carte</span>}
    >
      <div className="flex flex-col gap-1 px-5 pt-1 pb-3" onKeyDown={onKeyDown}>
        <input
          autoFocus
          value={title}
          maxLength={200}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Titre de la carte"
          aria-label="Titre"
          className="w-full bg-transparent text-lg font-semibold text-ink outline-none placeholder:text-ink-faint"
        />
        <textarea
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          placeholder="Ajouter une description… (markdown)"
          aria-label="Description"
          rows={6}
          className="min-h-32 w-full resize-y bg-transparent text-sm leading-relaxed text-ink-soft outline-none placeholder:text-ink-faint"
        />
        {/* Les propriétés posées, une ligne chacune ; on en ajoute comme sur la page carte. */}
        {parent || dueAt !== null ? (
          <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 pt-1 text-sm">
            {parent ? (
              <>
                <dt className="text-xs text-ink-faint">Parente</dt>
                <dd className="flex min-w-0 items-center gap-1.5 text-ink-soft"><span className="truncate"><span className="text-ink-faint">#{parent.number}</span> {parent.title}</span><Remove onClick={() => setParent(null)} /></dd>
              </>
            ) : null}
            {dueAt !== null ? (
              <>
                <dt className="text-xs text-ink-faint">Échéance</dt>
                <dd className="flex items-center gap-1.5 text-ink-soft">{new Date(dueAt).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'long' })}<Remove onClick={() => setDueAt(null)} /></dd>
              </>
            ) : null}
          </dl>
        ) : null}
        {parent && dueAt !== null ? null : (
          <div className="-ml-2 pt-1">
            <PropertyAdder projectId={project.id} draft={{ parent, dueAt, onParent: setParent, onDue: setDueAt }} trigger={<AddButton>Ajouter une propriété</AddButton>} />
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-5 py-3">
        {/* Avec quoi la préparation part : tes options par défaut, ou les tiennes au brouillon. */}
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 text-xs text-ink-faint">
          <span>Préparée par</span>
          <span className="inline-flex items-center gap-1 text-ink-soft"><AgentIcon agent={agent} size={12} decorative />{AGENT_LABELS[agent]}</span>
          <span>·</span>
          <span className="text-ink-soft">{'model' in config && config.model ? config.model : 'modèle par défaut'}</span>
          {environments ? <EnvironmentPill environment={environments.default} inline className="flex" /> : null}
          <span>· racine</span>
          <button type="button" onClick={() => setCustom(!custom)} className={cx('ml-1 underline-offset-2 hover:text-ink hover:underline', custom && 'text-accent')}>
            {custom ? 'choisir au brouillon ✓' : 'choisir les options'}
          </button>
        </span>
        <Button size="sm" variant="ghost" disabled={!title.trim() || create.isPending} onClick={submit}>Créer sans préparer</Button>
        <Button size="sm" variant="secondary" icon={<Sparkles size={14} />} disabled={(!title.trim() && !description.trim()) || create.isPending || launch.isPending} onClick={prepare}>
          Créer et préparer <kbd className="ml-1 text-micro text-ink-faint">⌘↵</kbd>
        </Button>
      </div>
    </Dialog>
  )
}

function Remove({ onClick }: { onClick: () => void }) {
  return <button type="button" aria-label="Retirer" onClick={onClick} className="shrink-0 rounded p-0.5 text-ink-faint hover:bg-surface-high hover:text-ink"><X size={12} /></button>
}

/** Un titre provisoire tiré de la description, quand on n'en a pas écrit. */
function firstWords(text: string): string {
  const line = text.trim().split('\n')[0] ?? ''
  return line.length > 80 ? `${line.slice(0, 77)}…` : line || 'Idée à préparer'
}
