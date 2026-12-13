import { FileText, FolderPlus } from 'lucide-react'
import { useId, useMemo, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import type { ConversationDto, ProjectDto } from '@solera/protocol'
import { Button, Dialog, DialogBody, DialogClose, DialogFooter, useUiLabels } from '@solera/ui'
import { PickerDialog, PickerRow } from './PickerDialog'
import { AGENT_LABELS } from './AgentIcon'
import { ProjectAvatar } from './ProjectAvatar'
import { ApiRequestError } from '../lib/api'
import { conversationPath } from '../lib/conversation-route'
import { interruptConversation, useMoveConversation } from '../lib/conversations'
import { useTranslate } from '../lib/i18n'
import { useProjects } from '../lib/projects'
import { notePath, useKeepConversationAsNote, useVaultState } from '../lib/vault'

/** Le temps laissé à un tour interrompu pour se terminer avant de renoncer. */
const STOP_TIMEOUT_MS = 15_000
const STOP_POLL_MS = 400

/** Pourquoi le rangement n'a pas eu lieu, tel que le dialogue le dit. */
export type ArrangeRefusal =
  | { kind: 'busy'; projectId: string | null }
  | { kind: 'stuck'; projectId: string | null }
  | { kind: 'other'; message: string }

const isBusy = (err: unknown) => err instanceof ApiRequestError && err.code === 'conversation_busy'

/**
 * Le geste de rangement d'un fil, et les dialogues qui le suivent.
 *
 * Tenu hors du menu `⋯`, qui démonte son contenu en se refermant : un refus arrivé
 * après la fermeture n'aurait plus personne pour s'afficher, et c'est ainsi qu'un clic
 * pendant un tour ne faisait rien (carte #118). L'appelant rend `dialogs` à côté de
 * son menu, pas dedans.
 *
 * Pendant un tour, le serveur refuse : le CLI tourne dans le dossier que le rangement
 * changerait. Le refus le dit et propose d'arrêter le tour. Pas de rangement différé
 * qui s'appliquerait tout seul à la fin du tour : une action qui se fait au bout d'un
 * temps indéfini se lit mal. Arrêter puis ranger est un geste immédiat, qui attend
 * seulement que le tour interrompu se termine.
 */
export function useArrangeConversation(conversation: ConversationDto) {
  const t = useTranslate()
  const navigate = useNavigate()
  const move = useMoveConversation()
  const keep = useKeepConversationAsNote()
  const { data: vault } = useVaultState()
  const candidates = useCandidates(conversation)
  const [refusal, setRefusal] = useState<ArrangeRefusal | null>(null)
  const [stopping, setStopping] = useState(false)
  const [searching, setSearching] = useState(false)
  const [arranging, setArranging] = useState(false)

  // Le fil change d'adresse : rester sur l'ancienne afficherait une page introuvable à
  // qui vient précisément de le ranger.
  const arrived = (moved: ConversationDto) => {
    setRefusal(null)
    navigate(conversationPath(moved), { replace: true })
  }

  const toProject = (projectId: string | null) => {
    move.mutate(
      { id: conversation.id, projectId },
      {
        onSuccess: arrived,
        onError: (err) =>
          setRefusal(isBusy(err) ? { kind: 'busy', projectId } : { kind: 'other', message: err.message }),
      },
    )
  }

  const stopAndMove = async (projectId: string | null) => {
    setStopping(true)
    try {
      await interruptConversation(conversation.id)
      const deadline = Date.now() + STOP_TIMEOUT_MS
      for (;;) {
        try {
          arrived(await move.mutateAsync({ id: conversation.id, projectId }))
          return
        } catch (err) {
          if (!isBusy(err)) {
            setRefusal({ kind: 'other', message: err instanceof Error ? err.message : String(err) })
            return
          }
          if (Date.now() > deadline) {
            setRefusal({ kind: 'stuck', projectId })
            return
          }
          await new Promise((resolve) => setTimeout(resolve, STOP_POLL_MS))
        }
      }
    } catch (err) {
      setRefusal({ kind: 'other', message: err instanceof Error ? err.message : String(err) })
    } finally {
      setStopping(false)
    }
  }

  const keepAsNote = () => {
    keep.mutate(
      {
        conversationId: conversation.id,
        roles: { user: t('arrange.note.user'), assistant: AGENT_LABELS[conversation.agent] },
      },
      {
        onSuccess: (note) => navigate(notePath(note)),
        onError: (err) => setRefusal({ kind: 'other', message: err.message }),
      },
    )
  }

  return {
    toProject,
    keepAsNote,
    canKeepAsNote: vault?.configured === true && !keep.isPending,
    openSearch: () => setSearching(true),
    /** La modale du fil libre, ouverte depuis l'en-tête de la conversation. */
    openFreeThread: () => setArranging(true),
    pending: move.isPending || keep.isPending,
    dialogs: (
      <>
        <ProjectSearchDialog
          conversation={conversation}
          open={searching}
          onOpenChange={setSearching}
          onPick={(projectId) => {
            setSearching(false)
            toProject(projectId)
          }}
        />
        <ArrangeFreeThreadDialog
          projects={candidates}
          open={arranging}
          onOpenChange={setArranging}
          canKeepAsNote={vault?.configured === true && !keep.isPending}
          onPick={(projectId) => {
            setArranging(false)
            toProject(projectId)
          }}
          onKeepAsNote={() => {
            setArranging(false)
            keepAsNote()
          }}
          onNewProject={() => {
            setArranging(false)
            navigate(`/projects/new?adopt=${conversation.id}`)
          }}
        />
        <ArrangeRefusalDialog
          refusal={refusal}
          stopping={stopping}
          onClose={() => setRefusal(null)}
          onStopAndMove={(projectId) => void stopAndMove(projectId)}
        />
      </>
    ),
  }
}

export type ArrangeConversation = ReturnType<typeof useArrangeConversation>

/** Les projets où ce fil peut aller. */
function useCandidates(conversation: ConversationDto): ProjectDto[] {
  const { data: projects } = useProjects()
  // Hors de ce fil, et hors des rangés : proposer le projet où l'on est déjà n'offre
  // rien, et un projet archivé n'est pas un endroit où poser du travail en cours.
  return useMemo(
    () =>
      (projects ?? []).filter(
        (project) => project.archivedAt === null && project.id !== conversation.projectId,
      ),
    [projects, conversation.projectId],
  )
}

/**
 * La ligne « Sans projet » de l'en-tête d'un fil libre, qui ouvre sa modale de
 * rangement. Le reste de l'en-tête ne change pas.
 */
export function ArrangeFreeThreadButton({ conversation }: { conversation: ConversationDto }) {
  const t = useTranslate()
  const arrange = useArrangeConversation(conversation)
  return (
    <>
      <button
        type="button"
        onClick={arrange.openFreeThread}
        disabled={arrange.pending}
        title={t('arrange.free.title')}
        className="block w-fit max-w-full truncate rounded-sm text-xs text-ink-faint hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
      >
        {t('arrange.free.trigger')}
      </button>
      {arrange.dialogs}
    </>
  )
}

/**
 * Le refus d'un rangement, dit en clair.
 *
 * Pendant un tour, il explique pourquoi le fil ne bouge pas et propose d'arrêter le
 * tour pour ranger tout de suite. Un tour qui ne s'arrête pas dans le délai est dit
 * aussi, plutôt que d'attendre sans fin.
 */
export function ArrangeRefusalDialog({
  refusal,
  stopping,
  onClose,
  onStopAndMove,
}: {
  refusal: ArrangeRefusal | null
  stopping: boolean
  onClose: () => void
  onStopAndMove: (projectId: string | null) => void
}) {
  const t = useTranslate()
  const labels = useUiLabels()
  const retryable = refusal && refusal.kind !== 'other' ? refusal : null
  const bodyId = useId()

  return (
    <Dialog
      open={refusal !== null}
      onOpenChange={(open) => { if (!open) onClose() }}
      title={refusal?.kind === 'other' ? t('arrange.refused.title') : t('arrange.busy.title')}
      // Le refus est le corps du dialogue et non une ligne sous son titre : il reste à
      // sa taille de lecture, relié à la fenêtre par son identifiant.
      aria-describedby={bodyId}
      width="form"
      dismissible={!stopping}
    >
      <DialogBody>
        <p id={bodyId} className="text-sm text-ink-soft">
          {refusal?.kind === 'busy'
            ? t('arrange.busy.body')
            : refusal?.kind === 'stuck'
              ? t('arrange.busy.stuck')
              : refusal?.message}
        </p>
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="ghost" disabled={stopping}>
            {retryable ? labels.cancel : t('arrange.refused.close')}
          </Button>
        </DialogClose>
        {retryable ? (
          <Button
            variant="primary"
            disabled={stopping}
            onClick={() => onStopAndMove(retryable.projectId)}
          >
            {stopping ? t('arrange.busy.stopping') : t('arrange.busy.stop')}
          </Button>
        ) : null}
      </DialogFooter>
    </Dialog>
  )
}

/**
 * Chercher un projet quand les récents ne suffisent pas.
 *
 * Un champ et une liste, rien d'autre : ce n'est pas la palette, qui cherche partout,
 * mais la suite d'un geste déjà engagé — on sait ce qu'on range, il ne reste qu'à dire où.
 */
function ProjectSearchDialog({
  conversation,
  open,
  onOpenChange,
  onPick,
}: {
  conversation: ConversationDto
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (projectId: string) => void
}) {
  const t = useTranslate()
  return (
    <ProjectPickerDialog
      title={t('arrange.search.title')}
      projects={useCandidates(conversation)}
      open={open}
      onOpenChange={onOpenChange}
      onPick={onPick}
    />
  )
}

/**
 * Ranger un fil libre, depuis son en-tête (carte #118).
 *
 * L'en-tête d'un fil rangé garde le nom de son projet en lien : seul le fil libre, qui
 * n'a pas de projet à nommer, ouvre cette modale. Elle reprend la recherche et y ajoute
 * les deux autres destinations : garder le fil en note dans le Savoir, ou en faire un
 * projet.
 */
export function ArrangeFreeThreadDialog({
  projects,
  open,
  onOpenChange,
  canKeepAsNote,
  onPick,
  onKeepAsNote,
  onNewProject,
}: {
  projects: ProjectDto[]
  open: boolean
  onOpenChange: (open: boolean) => void
  canKeepAsNote: boolean
  onPick: (projectId: string) => void
  onKeepAsNote: () => void
  onNewProject: () => void
}) {
  const t = useTranslate()
  return (
    <ProjectPickerDialog
      title={t('arrange.free.title')}
      projects={projects}
      open={open}
      onOpenChange={onOpenChange}
      onPick={onPick}
      footer={
        <>
          <PickerRow icon={<FileText size={16} />} disabled={!canKeepAsNote} onClick={onKeepAsNote}>
            {t('arrange.vault')}
          </PickerRow>
          <PickerRow icon={<FolderPlus size={16} />} onClick={onNewProject}>
            {t('arrange.newProject')}
          </PickerRow>
        </>
      }
    />
  )
}

/** Un champ, la liste des projets qui y répondent, et ce que l'appelant ajoute dessous. */
export function ProjectPickerDialog({
  title,
  projects,
  open,
  onOpenChange,
  onPick,
  footer,
}: {
  title: string
  projects: ProjectDto[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onPick: (projectId: string) => void
  footer?: ReactNode
}) {
  const t = useTranslate()
  return (
    <PickerDialog
      title={title}
      items={projects}
      keyOf={(project) => project.id}
      labelOf={(project) => project.name}
      iconOf={(project) => <ProjectAvatar project={project} className="size-4" />}
      open={open}
      onOpenChange={onOpenChange}
      onPick={(project) => onPick(project.id)}
      placeholder={t('arrange.search.placeholder')}
      empty={t('arrange.search.empty')}
      footer={footer}
    />
  )
}
