import { ArrowUp, Sparkles, Check, ChevronDown, FolderTree, GitBranch, IdCard, Plus } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { cardBranchName, environmentKey, isConfined, unattendedConfig, type AgentConfig, type AgentKind, type ExecutionEnvironment, type ProjectDto } from '@solera/protocol'
import { IconButton, Menu, MenuItem, cx } from '@solera/ui'
import { AGENT_LABELS, AgentIcon } from '../AgentIcon'
import { ModelControl } from '../chat/ModelControl'
import { useAgentSettings } from '../chat/agent-settings'
import { EnvironmentIcon, labelKey } from '../Environment'
import { useBranches, useCreateWorktree, useWorktrees } from '../../lib/worktrees'
import { useTranslate } from '../../lib/i18n'
import { useAgentAvailability } from '../../lib/agents'
import { useAllConversations, useCreateConversation } from '../../lib/conversations'
import { conversationPath } from '../../lib/conversation-route'
import { useProjectEnvironments } from '../../lib/projects'
import { inheritedConfigFor, useUserSettings } from '../../lib/user-settings'
import { uuidv4 } from '../../lib/uuid'
import { lastUsedAccount, useReadyAccounts, withSoleraAccount } from '../../routes/DraftConversationPage'

/*
 * Lancer une session sans quitter l'écran (#352) : une zone de texte et, dessous, les mêmes
 * réglages que l'écran de nouvelle session (CLI, modèle, compte, environnement, dossier),
 * déjà sur les défauts de la personne. Entrée lance et ouvre la session. Le même composant
 * sert sur la page carte et à la création d'une carte.
 */

export interface LaunchTarget {
  /** Null : une session sans carte. */
  cardId: string | null
  /** Le titre de la session ; absent, il viendra du premier message. */
  title?: string
  /** Le numéro et le titre de la carte, pour le nom de branche d'un worktree neuf. */
  card?: { number: number; title: string }
  /** Le worktree déjà rattaché à la carte, s'il y en a un. */
  worktreeId?: string | null
}

export function SessionLauncher({
  project,
  target,
  initialText,
  placeholder,
  submitLabel,
  extra,
  allowEmpty = false,
  hideText = false,
  presets = [],
  onCancel,
  launchRef,
}: {
  /**
   * Des départs tout faits (une skill, en somme) : orchestrer, préparer, réaliser. Un
   * clic remplit la consigne ; c'est toujours une session ordinaire.
   */
  presets?: { label: string; text: string }[]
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
  /** Reçoit le lancement, pour un raccourci posé hors du lanceur (⌘↵ de la fenêtre de création). */
  launchRef?: MutableRefObject<(() => void) | null>
}) {
  const t = useTranslate()
  const navigate = useNavigate()
  const textarea = useRef<HTMLTextAreaElement>(null)
  const [text, setText] = useState(initialText ?? '')

  const { data: conversations } = useAllConversations()
  const { data: userSettings } = useUserSettings()
  const { data: environments } = useProjectEnvironments(project.id)
  const { data: availability } = useAgentAvailability()
  const readyAccounts = useReadyAccounts()
  const create = useCreateConversation(project.id)

  const suggested: AgentKind = conversations?.find((entry) => entry.projectId === project.id)?.agent ?? 'claude'
  const [chosenAgent, setChosenAgent] = useState<AgentKind | null>(null)
  const agent = chosenAgent ?? suggested
  const [environment, setEnvironment] = useState<ExecutionEnvironment | null>(null)
  const knownTarget = typeof target === 'function' ? null : target
  const [worktreeId, setWorktreeId] = useState<string | null>(knownTarget?.worktreeId ?? null)

  const current = environment ?? environments?.default
  const confined = current ? isConfined(current) : false
  const defaults = useMemo(() => {
    const inherited = withSoleraAccount(inheritedConfigFor(agent, userSettings, project), readyAccounts[agent], lastUsedAccount(conversations, agent))
    return confined ? unattendedConfig(inherited) : inherited
  }, [agent, userSettings, project, readyAccounts, conversations, confined])
  const [config, setConfig] = useState<AgentConfig | null>(null)
  const effective = config?.agent === agent ? config : defaults
  const onConfigChange = useCallback((next: AgentConfig) => setConfig(next), [])
  const { groups } = useAgentSettings({ config: effective, onConfigChange })

  const agents = (availability?.agents ?? []).filter((entry) => entry.installed)
  const accountGroup = agent === 'opencode' ? undefined : groups.find((group) => group.key === 'account')
  const { data: worktrees } = useWorktrees(project.git !== null ? project.id : undefined)
  const { data: branches } = useBranches(project.git !== null ? project.id : undefined)
  const makeWorktree = useCreateWorktree(project.id)
  const newBranch = knownTarget?.card ? cardBranchName(knownTarget.card.number, knownTarget.card.title) : null

  // Tout le lancement, cible comprise (la carte d'une fenêtre de création) : un second clic n'en crée pas une autre.
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const blocked = (!text.trim() && !allowEmpty) || busy
  const launch = async () => {
    if (blocked) return
    setBusy(true)
    setFailure(null)
    try {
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
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }
  if (launchRef) launchRef.current = () => void launch()

  return (
    <div
      // Quitté sans rien écrire, le lanceur se referme : il ne reste ouvert que s'il porte un brouillon.
      onBlur={(event) => {
        const box = event.currentTarget
        if (!onCancel || box.contains(event.relatedTarget as Node)) return
        // Un menu de réglage s'ouvre hors de la boîte : on attend qu'il soit là pour juger.
        window.setTimeout(() => {
          if (box.contains(document.activeElement) || document.querySelector('[role="menu"]')) return
          if (!text.trim() || text === initialText) onCancel()
        }, 150)
      }}
      className={cx('flex flex-col', !hideText && 'rounded-lg border border-line bg-canvas focus-within:border-accent/50')}
    >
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
        placeholder={placeholder ?? t('launcher.placeholder')}
        rows={3}
        className="w-full resize-none bg-transparent px-3 pt-2.5 text-sm leading-relaxed text-ink outline-none placeholder:text-ink-faint"
      />}
      {presets.length && !hideText ? (
        <div className="flex flex-wrap gap-1.5 px-3 pt-1">
          {presets.map((preset) => (
            <button
              key={preset.label}
              type="button"
              onClick={() => { setText(preset.text); textarea.current?.focus() }}
              className={cx('inline-flex h-6 items-center gap-1 rounded-full border px-2 text-xs transition-colors', text === preset.text ? 'border-accent/50 bg-accent-wash text-ink' : 'border-line text-ink-soft hover:border-line-strong hover:text-ink')}
            >
              <Sparkles size={11} className="text-ink-faint" />
              {preset.label}
            </button>
          ))}
        </div>
      ) : null}
      {/* Les réglages de la session, sur les défauts ; chacun se change d'un clic. */}
      <div className={cx('flex flex-wrap items-center gap-1.5 text-xs', hideText ? '' : 'px-2 pt-1 pb-2')}>
        <Pick
          icon={<AgentIcon agent={agent} size={13} decorative />}
          label={AGENT_LABELS[agent]}
          title={t('launcher.cli')}
          options={agents.map((entry) => ({ value: entry.agent, label: AGENT_LABELS[entry.agent], icon: <AgentIcon agent={entry.agent} size={14} decorative /> }))}
          value={agent}
          onChange={(value) => setChosenAgent(value as AgentKind)}
        />
        <ModelControl agent={agent} groups={groups} disabled={busy} inputRef={textarea} />
        {accountGroup ? (
          <Pick
            icon={<IdCard size={13} />}
            label={accountGroup.options.find((option) => option.value === accountGroup.value)?.label ?? t('launcher.account')}
            title={t('launcher.account')}
            options={accountGroup.options.map((option) => ({ value: option.value, label: option.listed ?? option.label, hint: option.hint }))}
            value={accountGroup.value}
            onChange={accountGroup.onChange}
          />
        ) : null}
        {environments ? (
          <Pick
            icon={<EnvironmentIcon environment={environment ?? environments.default} size={13} />}
            label={t(labelKey(environment ?? environments.default))}
            title={t('launcher.environment')}
            options={environments.choices.map((choice) => ({ value: environmentKey(choice), label: t(labelKey(choice)), icon: <EnvironmentIcon environment={choice} size={14} /> }))}
            value={environmentKey(environment ?? environments.default)}
            onChange={(value) => setEnvironment(environments.choices.find((choice) => environmentKey(choice) === value) ?? null)}
          />
        ) : null}
        {project.git !== null ? (
          <Pick
            icon={worktreeId ? <GitBranch size={13} /> : <FolderTree size={13} />}
            label={worktreeId ? (worktrees?.find((entry) => entry.id === worktreeId)?.name ?? t('launcher.worktree')) : t('launcher.projectFolder')}
            title={t('launcher.folder')}
            options={[
              { value: ROOT, label: t('launcher.projectFolder'), icon: <FolderTree size={14} />, hint: branches?.current ?? undefined },
              ...(worktrees ?? []).map((entry) => ({ value: entry.id, label: entry.name, icon: <GitBranch size={14} />, hint: entry.git?.isDirty ? t('launcher.modified') : undefined })),
              ...(newBranch ? [{ value: NEW, label: t('launcher.newWorktree'), icon: <Plus size={14} />, hint: newBranch }] : []),
            ]}
            value={worktreeId ?? ROOT}
            onChange={(value) => {
              if (value === ROOT) return setWorktreeId(null)
              if (value !== NEW) return setWorktreeId(value)
              if (!newBranch) return
              makeWorktree.mutate(
                { name: newBranch, baseRef: branches?.current || 'HEAD', ...(knownTarget?.cardId ? { cardId: knownTarget.cardId } : {}) },
                { onSuccess: (created) => setWorktreeId(created.id) },
              )
            }}
          />
        ) : null}
        <span className="ml-auto flex items-center gap-1.5">
          {extra}
          {submitLabel === undefined || typeof submitLabel === 'string' ? (
            <IconButton label={submitLabel ?? t('launcher.submit')} size="sm" disabled={blocked} onClick={() => void launch()} className={cx('bg-accent text-white hover:bg-accent/90 disabled:opacity-40')}>
              <ArrowUp size={14} />
            </IconButton>
          ) : (
            <button type="button" disabled={blocked} onClick={() => void launch()} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line px-2.5 text-xs font-medium text-ink hover:border-line-strong disabled:opacity-40">
              {submitLabel}
            </button>
          )}
        </span>
      </div>
      {failure ? <p role="alert" className="px-3 pb-2 text-xs text-critical">{t('launcher.failed', { error: failure })}</p> : null}
    </div>
  )
}

const ROOT = '__root'
const NEW = '__new'

interface PickOption { value: string; label: string; icon?: ReactNode; hint?: string }

/** Un réglage de la rangée : une pastille discrète (icône, valeur, chevron) et son menu. */
function Pick({ icon, label, title, options, value, onChange }: {
  icon: ReactNode
  label: string
  title: string
  options: PickOption[]
  value: string
  onChange: (value: string) => void
}) {
  return (
    <Menu
      align="start"
      trigger={
        <button type="button" title={title} className="inline-flex h-7 max-w-56 items-center gap-1.5 rounded-md px-1.5 text-xs text-ink-soft transition-colors hover:bg-surface-high hover:text-ink data-[state=open]:bg-surface-high">
          <span className="flex shrink-0 text-ink-faint">{icon}</span>
          <span className="truncate">{label}</span>
          <ChevronDown size={12} className="shrink-0 text-ink-faint" />
        </button>
      }
    >
      {options.map((option) => (
        <MenuItem key={option.value} icon={option.icon} onSelect={() => onChange(option.value)}>
          <span className="flex min-w-0 items-center gap-2">
            <span className="flex min-w-0 flex-col">
              <span className="truncate">{option.label}</span>
              {option.hint ? <span className="truncate text-xs text-ink-faint">{option.hint}</span> : null}
            </span>
            {option.value === value ? <Check size={13} className="ml-auto shrink-0 text-accent" /> : null}
          </span>
        </MenuItem>
      ))}
    </Menu>
  )
}
