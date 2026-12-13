import { Archive, ArchiveRestore, FolderInput, MoreHorizontal, Pencil, Pin, Trash2 } from 'lucide-react'
import { memo, useMemo, useState, type ReactNode } from 'react'
import { NavLink, useNavigate } from 'react-router-dom'
import { useGuardedArchive } from '../ArchiveRequestsDialog'
import type { ConversationDto } from '@solera/protocol'
import { useArrangeConversation } from '../ArrangeConversation'
import {
  useArchiveConversation,
  useDeleteConversation,
  usePinConversation,
  useRenameConversation,
} from '../../lib/conversations'
import { useLiveBackground, useLiveLoops, useLiveSeq, useLiveStatus } from '../../lib/conversation-status'
import { conversationPath, useOpenConversationId } from '../../lib/conversation-route'
import { useDisplaySettings } from '../../lib/display-settings'
import { useTranslate } from '../../lib/i18n'
import { useMediaQuery } from '../../lib/viewport'
import { isUnreadSettled } from '../../lib/reads'
import { buildSidebarSignals, threadState } from '../../lib/signals'
import { AGENT_LABELS } from '../AgentIcon'
import { ProjectAvatar } from '../ProjectAvatar'
import { rowDotState, SignalDot } from '../chat/Signals'
import { RenameInput } from './RenameInput'
import { useRowMenu } from './row-menu'
import { cx, IconButton, Menu, MenuItem, MenuSeparator } from '@solera/ui'
import { SessionStateDot } from '../sessions/SessionState'

/**
 * Un fil en une ligne, 32 px : titre tronqué, puce du projet, et une seule case au bout.
 *
 * La case porte la pastille du fil : son état, sinon son worktree disparu, sinon son
 * épingle. Au survol, elle laisse place au « ⋯ », et l'épingle s'ouvre à sa gauche. Plus
 * d'icône d'agent ni de dossier barré à côté du titre (#354) : ils le coupaient sur
 * chaque ligne, et l'agent se lit dans l'infobulle.
 *
 * Elle en prenait deux — titre replié et relevé de volume dessous. Le relevé passe au
 * réglage *Affichage*, et le titre se tronque : la colonne liste, elle ne détaille pas.
 *
 * Plus de signet : la section *Signets* a disparu de la colonne, et avec elle le bouton
 * et l'entrée de menu qui la remplissaient.
 *
 * Mémoïsée : la liste est réécrite à chaque curseur de lecture, et seule la ligne dont
 * l'objet a changé doit rendre. Le reste de son état vient de ses propres abonnements
 * (statut vivant, route ouverte, réglages), qui la rendent d'eux-mêmes.
 */
export const ConversationLine = memo(function ConversationLine({
  conversation,
  project,
  onNavigate,
  lead,
  indent = 0,
}: {
  /** Le retrait de la ligne dans un arbre, en pixels. */
  indent?: number
  /** Une icône dans la colonne du chevron des cartes, pour s'y aligner. */
  lead?: ReactNode
  conversation: ConversationDto
  /** Montré en puce quand la ligne vit hors de son projet — dans le lieu *Fils*. */
  project?: Parameters<typeof ProjectAvatar>[0]['project']
  onNavigate: () => void
}) {
  const t = useTranslate()
  const display = useDisplaySettings()
  const rename = useRenameConversation()
  const remove = useDeleteConversation()
  const setArchived = useArchiveConversation()
  // Archiver retire les demandes en attente du fil : une fenêtre le dit d'abord (#119).
  const guarded = useGuardedArchive()
  const setPinned = usePinConversation()
  const isArchived = conversation.archivedAt !== null
  const navigate = useNavigate()
  const openId = useOpenConversationId()
  // Au doigt, pas de survol pour révéler l'épingle : elle passe dans le ⋯.
  const coarse = useMediaQuery('(pointer: coarse)')
  const [editing, setEditing] = useState(false)
  // Tenu ici et non dans le menu, qui démonte son contenu en se refermant.
  const arrange = useArrangeConversation(conversation)
  const rowMenu = useRowMenu()
  // Le statut du socket prime sur celui de la liste, qui date de son chargement.
  const status = useLiveStatus(conversation.id) ?? conversation.status
  const background = useLiveBackground(conversation.id)
  const loops = useLiveLoops(conversation.id)
  const pushedSeq = useLiveSeq(conversation.id)
  const signals = useMemo(
    () => buildSidebarSignals({ status, background, loops }),
    [status, background, loops],
  )
  const loop = signals.find((signal) => signal.kind === 'loop') ?? null
  const togglePin = () => setPinned.mutate({ id: conversation.id, pinned: !conversation.pinned })
  const pinLabel = t(conversation.pinned ? 'shell.conversation.unpin' : 'shell.conversation.pin')
  const commit = (draft: string) => {
    setEditing(false)
    const value = draft.trim()
    if (value && value !== conversation.title) {
      rename.mutate({ id: conversation.id, title: value })
    }
  }

  if (editing) {
    return (
      <li>
        <RenameInput
          value={conversation.title}
          onCommit={commit}
          onCancel={() => setEditing(false)}
          className="h-8 w-full rounded-md border border-accent bg-sunken px-2 text-sm text-ink outline-none"
        />
      </li>
    )
  }

  const isActive = openId === conversation.id
  const unread = !isActive && isUnreadSettled(conversation, pushedSeq, status === 'running' || background > 0)
  const state = threadState({ status, busy: background > 0, unread })
  const mark = <RowMark state={rowDotState(state)} loop={loop} gone={conversation.worktreeGone} pinned={conversation.pinned} />

  return (
    <li
      onContextMenu={rowMenu.onContextMenu}
      className={cx(
        // Au doigt, le ⋯ de 44 px touche le bord du conteneur : son centre tombe à
        // l'aplomb du × de la bande, du chevron des projets et des compteurs des lieux.
        'group/row flex h-11 items-center rounded-md pr-0.5 transition-colors md:h-8 pointer-coarse:h-11 pointer-coarse:pr-0',
        isActive ? 'bg-accent-wash' : 'hover:bg-surface-high hover:text-ink',
        isActive || unread ? 'text-ink' : 'text-ink-soft',
      )}
    >
      <NavLink
        to={conversationPath(conversation)}
        title={`${conversation.title} · ${AGENT_LABELS[conversation.agent]}`}
        onClick={onNavigate}
        onDoubleClick={(event) => {
          event.preventDefault()
          if (conversation.isOwner) setEditing(true)
        }}
        /* Un pas sous le projet : l'arbre doit se lire comme un arbre, et deux lignes de
           même taille ne disent pas laquelle porte l'autre. `text-xs` et non les 13 px
           de la maquette — l'échelle de texte est fermée à six pas dans `tokens.ts`, et
           13 px n'en est pas un. */
        style={indent ? { paddingLeft: 10 + indent } : undefined}
        className="flex h-full min-w-0 flex-1 items-center gap-2.5 px-2.5 text-xs"
      >
        {lead ? <span className="flex size-4 shrink-0 items-center justify-center text-ink-faint">{lead}</span> : null}
        <span className={cx('min-w-0 flex-1 truncate', unread && 'font-medium')}>{conversation.title}</span>
        {/* Le non-lu n'a plus de point, le gras le dit : un lecteur d'écran l'entend ici. */}
        {unread ? <span className="sr-only">{t('sessionState.unread')}</span> : null}
        {project && display.projectDot ? <ProjectAvatar project={project} className="size-3" /> : null}
        {/* Au doigt, le ⋯ reste affiché : la pastille ne peut plus partager sa case,
            elle s'y posait dessus. Elle passe au bout du titre. */}
        {coarse ? mark : null}
      </NavLink>

      {/* L'épingle n'a plus de case à elle : elle s'ouvre à gauche du ⋯ au survol, au
          clavier et menu ouvert, et le titre ne cède sa place que le temps du geste. Au
          repos, un fil épinglé le dit par sa pastille. Au doigt, épingler passe par le ⋯. */}
      {conversation.isOwner && !coarse ? (
        <span className="hidden size-7 shrink-0 items-center justify-center group-hover/row:flex group-has-[:focus-visible]/row:flex group-has-[[data-state=open]]/row:flex">
          <IconButton label={pinLabel} size="sm" onClick={togglePin} className="text-ink-soft">
            <Pin size={13} className={cx(conversation.pinned && 'fill-current')} />
          </IconButton>
        </span>
      ) : null}

      {/* La pastille et le « ⋯ » partagent un seul emplacement, à l'aplomb du « + » de
          *Sessions* et du chevron du projet : une colonne d'icônes et non trois
          alignements voisins. Au survol la pastille s'efface et le menu prend sa
          place — le même échange que le compteur d'un lieu et sa flèche. La boîte a la
          taille du bouton pour que le remplacement ne décale rien.

          Opacité et non `hidden` : l'état reste annoncé aux lecteurs d'écran pendant
          que la souris passe, et `pointer-events-none` laisse le clic au bouton. */}
      <span className="relative flex size-11 shrink-0 items-center justify-center md:size-7 pointer-coarse:size-11">
        {coarse ? null : (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center gap-1 transition-opacity group-hover/row:opacity-0 group-focus-within/row:opacity-0">
            {mark}
          </span>
        )}

        <Menu
          open={rowMenu.open}
          onOpenChange={rowMenu.onOpenChange}
          trigger={
            <IconButton
              label={t('shell.conversation.actions')}
              size="sm"
              className="opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100"
            >
              <MoreHorizontal size={14} />
            </IconButton>
          }
        >
          <MenuItem icon={<Pencil size={14} />} disabled={!conversation.isOwner} onSelect={() => setEditing(true)}>
            {t('shell.rename')}
          </MenuItem>
          {coarse ? (
            <MenuItem icon={<Pin size={14} />} disabled={!conversation.isOwner} onSelect={togglePin}>
              {pinLabel}
            </MenuItem>
          ) : null}
          {/* Carte #14 : le rangement vit ici, entre renommer et archiver, parce que
              c'est le même registre — ce qu'on fait d'un fil sans y entrer. Un tir de
              tâche planifiée reste où sa tâche l'a mis. */}
          {conversation.isOwner && conversation.scheduleId === null ? (
            // Un seul geste, une seule fenêtre : un projet de la liste, un projet neuf ou une note.
            <MenuItem icon={<FolderInput size={14} />} onSelect={arrange.openFreeThread}>{t('sidebar.session.move')}</MenuItem>
          ) : null}
          <MenuItem
            icon={isArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            disabled={!conversation.isOwner}
            onSelect={() =>
              isArchived ? setArchived.mutate({ id: conversation.id, archived: false }) : guarded.archive([conversation.id])
            }
          >
            {isArchived ? t('shell.conversation.unarchive') : t('shell.conversation.archive')}
          </MenuItem>
          <MenuSeparator />
          <MenuItem
            icon={<Trash2 size={14} />}
            tone="critical"
            disabled={!conversation.isOwner}
            onSelect={() => {
              if (!confirm(t('shell.conversation.deleteConfirm', { title: conversation.title }))) return
              const wasOpen = openId === conversation.id
              remove.mutate(conversation.id, {
                // Ne quitter la vue que si c'est bien celle qu'on vient de supprimer.
                onSuccess: () => {
                  // Supprimer le fil ouvert renvoie à la porte de son projet, ou au
                  // brouillon libre quand il n'en avait pas.
                  if (wasOpen) {
                    navigate(conversation.projectId ? `/p/${conversation.projectId}` : '/c/new')
                  }
                },
              })
            }}
          >
            {t('shell.delete')}
          </MenuItem>
        </Menu>
      </span>
      {arrange.dialogs}
      {guarded.dialog}
    </li>
  )
})

/**
 * La pastille d'un fil, dans sa case : l'état et la boucle quand il y en a (sauf le
 * non-lu, que dit le gras du titre), sinon un
 * anneau pour un worktree disparu, sinon une épingle pour un fil épinglé. Un état
 * actif l'emporte : il dit ce qui se passe maintenant, les deux autres sont durables,
 * et le bandeau du fil redit le worktree disparu dès qu'on l'ouvre.
 */
function RowMark({ state, loop, gone, pinned }: {
  state: ReturnType<typeof rowDotState>
  loop: ReturnType<typeof buildSidebarSignals>[number] | null
  gone: boolean
  pinned: boolean
}) {
  const t = useTranslate()
  if (state || loop) {
    return (
      <span className="flex shrink-0 items-center gap-1">
        {state ? <SessionStateDot state={state} /> : null}
        {loop ? <SignalDot signal={loop} /> : null}
      </span>
    )
  }
  if (gone) {
    const label = t('conversation.worktreeGone.marker')
    return (
      <span
        role="img"
        aria-label={label}
        title={label}
        data-worktree-gone-marker
        className="block size-2 shrink-0 rounded-full border-[1.5px] border-caution"
      />
    )
  }
  if (pinned) {
    const label = t('shell.conversation.pinned')
    return (
      <span role="img" aria-label={label} title={label} data-pinned-marker className="flex shrink-0 text-ink-faint">
        <Pin size={11} className="fill-current" />
      </span>
    )
  }
  return null
}
