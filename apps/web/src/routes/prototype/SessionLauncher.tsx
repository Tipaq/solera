import { ArrowUp, ChevronDown } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { cardBranchName, unattendedConfig, type AgentConfig, type AgentKind, type ExecutionEnvironment, type ProjectDto } from '@solera/protocol'
import { IconButton, Menu, MenuItem, cx } from '@solera/ui'
import { AGENT_LABELS, AgentIcon } from '../../components/AgentIcon'
import { DraftAccount } from '../../components/chat/DraftAccount'
import { ModelControl } from '../../components/chat/ModelControl'
import { useAgentSettings } from '../../components/chat/agent-settings'
import { EnvironmentSelect } from '../../components/Environment'
import { WorktreeSelect } from '../../components/WorktreeSelect'
import { useAgentAuth, useAgentAvailability } from '../../lib/agents'
import { useAllConversations, useCreateConversation } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { useProjectEnvironments } from '../../lib/projects'
import { useUsagePeek } from '../../lib/usage-peek'
import { inheritedConfigFor, useUserSettings } from '../../lib/user-settings'
import { uuidv4 } from '../../lib/uuid'
import { lastUsedAccount, useReadyAccounts, withSoleraAccount } from '../DraftConversationPage'

/*
 * PROTOTYPE JETABLE (#352) — lancer une session sans quitter l'écran : une zone de texte et,
 * dessous, les mêmes réglages que l'écran de nouvelle conversation (CLI, modèle, compte,
 * environnement, dossier), déjà sur les défauts de la personne. Entrée lance et ouvre la
 * conversation. Le même composant sert sur la page carte et à la création d'une carte.
 */

export interface LaunchTarget {
  cardId: string
  /** Le titre du fil ; celui de la carte, par défaut. */
  title: string
  /** Le numéro et le titre de la carte, pour le nom de branche d'un worktree neuf. */
  card?: { number: number; title: string }
  /** Le worktree déjà rattaché à la carte, s'il y en a un. */
  worktreeId?: string | null
}

export function SessionLauncher({
  project,
  target,
  initialText,
  placeholder = 'Que doit faire la session ?',
  submitLabel = 'Lancer',
  extra,
  allowEmpty = false,
  hideText = false,
  onCancel,
}: {
  /** Sans zone de texte : la fenêtre de création a déjà la sienne. */
  hideText?: boolean
  project: ProjectDto
  /**
   * La carte à laquelle rattacher la session : connue d'avance, ou créée au moment de
   * lancer (la fenêtre de création) — elle renvoie alors aussi le message à envoyer.
   */
  target: LaunchTarget | ((text: string) => Promise<LaunchTarget & { text?: string }>)
  initialText?: string
  placeholder?: string
  submitLabel?: ReactNode
  /** Ce qui se pose à gauche du bouton de lancement (un second geste). */
  extra?: ReactNode
  /** Lancer sans texte : la cible fournit son message. */
  allowEmpty?: boolean
  onCancel?: () => void
}) {
  const navigate = useNavigate()
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState(initialText ?? '')

  const { data: conversations } = useAllConversations()
  const { data: userSettings } = useUserSettings()
  const { data: environments } = useProjectEnvironments(project.id)
  const { data: availability } = useAgentAvailability()
  const { data: auth } = useAgentAuth()
  const { data: peek } = useUsagePeek()
  const readyAccounts = useReadyAccounts()
  const create = useCreateConversation(project.id)

  const suggested: AgentKind = conversations?.find((entry) => entry.projectId === project.id)?.agent ?? 'claude'
  const [chosenAgent, setChosenAgent] = useState<AgentKind | null>(null)
  const agent = chosenAgent ?? suggested
  const [environment, setEnvironment] = useState<ExecutionEnvironment | null>(null)
  const knownTarget = typeof target === 'function' ? null : target
  const [worktreeId, setWorktreeId] = useState<string | null>(knownTarget?.worktreeId ?? null)

  const confined = (environment ?? environments?.default)?.confined ?? false
  const defaults = useMemo(() => {
    const inherited = withSoleraAccount(inheritedConfigFor(agent, userSettings, project), readyAccounts[agent], lastUsedAccount(conversations, agent))
    return confined ? unattendedConfig(inherited) : inherited
  }, [agent, userSettings, project, readyAccounts, conversations, confined])
  const [config, setConfig] = useState<AgentConfig | null>(null)
  const effective = config?.agent === agent ? config : defaults
  const onConfigChange = useCallback((next: AgentConfig) => setConfig(next), [])
  const { groups } = useAgentSettings({ config: effective, onConfigChange })

  const agents = (availability?.agents ?? []).filter((entry) => entry.installed)

  const launch = async () => {
    if ((!text.trim() && !allowEmpty) || create.isPending) return
    const resolved: LaunchTarget & { text?: string } = typeof target === 'function' ? await target(text.trim()) : target
    const created = await create.mutateAsync({
      agent,
      config: effective,
      worktreeId,
      cardId: resolved.cardId,
      title: resolved.title,
      ...(environment ? { environment } : {}),
      firstMessage: { clientMessageId: uuidv4(), text: resolved.text ?? text.trim(), attachmentIds: [], mentions: [], skills: [] },
    })
    navigate(conversationPath({ id: created.id, projectId: project.id }))
  }

  return (
    <div className={cx('flex flex-col', !hideText && 'rounded-lg border border-line bg-canvas focus-within:border-accent/50')}>
      {hideText ? null : <textarea
        ref={textarea}
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void launch()
          }
          if (event.key === 'Escape') onCancel?.()
        }}
        placeholder={placeholder}
        rows={3}
        className="w-full resize-none bg-transparent px-3 pt-2.5 text-sm leading-relaxed text-ink outline-none placeholder:text-ink-faint"
      />}
      {/* Les réglages de la session, sur les défauts ; chacun se change d'un clic. */}
      <div className={cx('flex flex-wrap items-center gap-1.5 text-xs', hideText ? '' : 'px-2 pt-1 pb-2')}>
        <Menu
          align="start"
          trigger={
            <button type="button" className="inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-ink-soft hover:bg-surface-high hover:text-ink">
              <AgentIcon agent={agent} size={13} decorative />
              {AGENT_LABELS[agent]}
              <ChevronDown size={12} className="text-ink-faint" />
            </button>
          }
        >
          {agents.map((entry) => (
            <MenuItem key={entry.agent} icon={<AgentIcon agent={entry.agent} size={14} decorative />} onSelect={() => setChosenAgent(entry.agent)}>
              {AGENT_LABELS[entry.agent]}
            </MenuItem>
          ))}
        </Menu>
        <ModelControl agent={agent} groups={groups} disabled={create.isPending} inputRef={textarea} />
        <span className="[&_select]:h-7 [&_select]:text-xs">
          <DraftAccount
            config={effective}
            onChange={setConfig}
            disabled={create.isPending}
            auth={auth?.entries.find((entry) => entry.agent === agent && entry.account === null)}
            peek={peek}
          />
        </span>
        {environments ? (
          <EnvironmentSelect
            value={environment ?? environments.default}
            choices={environments.choices}
            disabled={create.isPending}
            onChange={setEnvironment}
            hideLabel
          />
        ) : null}
        <WorktreeSelect
          projectId={project.id}
          value={worktreeId}
          onChange={setWorktreeId}
          isRepository={project.git !== null}
          suggestedName={knownTarget?.card ? cardBranchName(knownTarget.card.number, knownTarget.card.title) : undefined}
          cardId={knownTarget?.cardId}
        />
        <span className="ml-auto flex items-center gap-1.5">
          {extra}
          {typeof submitLabel === 'string' ? (
            <IconButton label={submitLabel} size="sm" disabled={(!text.trim() && !allowEmpty) || create.isPending} onClick={() => void launch()} className={cx('bg-accent text-white hover:bg-accent/90 disabled:opacity-40')}>
              <ArrowUp size={14} />
            </IconButton>
          ) : (
            <button type="button" data-launch disabled={(!text.trim() && !allowEmpty) || create.isPending} onClick={() => void launch()} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line px-2.5 text-xs font-medium text-ink hover:border-line-strong disabled:opacity-40">
              {submitLabel}
            </button>
          )}
        </span>
      </div>
      {create.isError ? <p role="alert" className="px-3 pb-2 text-xs text-critical">La session n'a pas pu partir : {String(create.error)}</p> : null}
    </div>
  )
}
