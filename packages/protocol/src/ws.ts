import { z } from 'zod'
import { conversationStatusSchema, type ConversationMetrics } from './api.js'
import type { AgentConfig } from './agent-config.js'
import type { SoleraEvent } from './events.js'
import type { InAppNotification } from './notifications.js'

/**
 * Une seule connexion WebSocket par onglet, multiplexée sur plusieurs conversations
 * (la sidebar suit les statuts pendant que la vue principale suit un fil).
 */

/** Au-delà, l'explorateur déplié coûte plus de veilles que la machine n'en accorde. */
export const MAX_WATCHED_PATHS = 200

/**
 * Les portées d'un répertoire de travail que le panneau montre : celui d'un fil, d'un
 * projet, ou d'un worktree sans session (carte #169).
 */
export const workspaceScopeSchema = z.enum(['conversation', 'project', 'worktree'])
export type WorkspaceScopeKind = z.infer<typeof workspaceScopeSchema>

export const clientMessageSchema = z.discriminatedUnion('t', [
  z.object({
    t: z.literal('subscribe'),
    conversationId: z.string(),
    afterSeq: z.number().int().min(0),
    /** Le client veut les corps lourds en références, comme dans la relecture REST. */
    bodies: z.literal(1).optional(),
  }),
  z.object({ t: z.literal('unsubscribe'), conversationId: z.string() }),
  /**
   * Dossiers dont le client affiche le contenu, et qu'il veut donc voir suivis sur le
   * disque. L'ensemble est déclaré entier à chaque fois plutôt que par ajouts et
   * retraits : le client connaît ses niveaux dépliés, et un delta perdu laisserait un
   * dossier suivi pour toujours ou plus du tout.
   */
  z.object({
    t: z.literal('watch-tree'),
    /**
     * L'explorateur vit aussi en vue projet, où aucune conversation n'existe : le
     * répertoire suivi est alors le workspace du projet plutôt que celui d'un fil ; et
     * sur un arbre sans session (portée `worktree`, carte #169), son dossier.
     */
    scope: workspaceScopeSchema,
    id: z.string(),
    // Borné parce que chaque dossier coûte une veille inotify, ressource comptée par
    // utilisateur sur la machine hôte.
    paths: z.array(z.string()).max(MAX_WATCHED_PATHS),
  }),
  z.object({ t: z.literal('ping') }),
  /**
   * L'onglet est-il visible, et à quel abonnement push correspond son appareil ? Le
   * serveur ne pousse pas de notification système vers un appareil où l'application est
   * sous les yeux : il y envoie un toast. Un onglet caché, ou qui n'a encore rien
   * déclaré, compte comme absent.
   */
  z.object({
    t: z.literal('presence'),
    visible: z.boolean(),
    endpoint: z.string().max(2000).nullable(),
  }),
])
export type ClientMessage = z.infer<typeof clientMessageSchema>

/**
 * Ce qu'une session fait en ce moment, en une ligne : l'outil qu'elle vient d'appeler, ce
 * sur quoi il porte, et les sous-agents qu'elle attend (#452). Le dernier appel reste
 * affiché tant que l'agent réfléchit sans rien appeler : c'est ce qu'on peut dire de plus
 * juste sur ce qu'il fait.
 */
export interface SessionActivity {
  /** Nom de l'outil, tel que l'adaptateur l'a ramené au vocabulaire commun (« Edit », « Bash »). */
  tool: string
  /** Ce sur quoi il porte : un fichier (son seul nom), une commande, un motif ; nul si rien ne le dit. */
  target: string | null
  /** Pour un sous-agent, sa sorte (« Explore ») ; nul pour tout autre outil. */
  agentType: string | null
  /**
   * Dernier fichier modifié par la session elle-même pendant ce tour, chemin entier, relatif
   * au répertoire de travail quand il en fait partie : c'est à l'écran de le couper.
   */
  file: string | null
  /** Sous-agents lancés pendant ce tour et pas encore revenus. */
  subagents: number
  /** Heure de l'appel, en millisecondes. */
  at: number
}

export type ServerMessage =
  | {
      t: 'event'
      conversationId: string
      seq: number
      ts: number
      event: SoleraEvent
    }
  | {
      t: 'status'
      conversationId: string
      status: z.infer<typeof conversationStatusSchema>
      /**
       * Vrai si un process CLI est encore vivant pour cette conversation.
       *
       * Distinct du statut : une conversation au repos peut avoir gardé sa session
       * chargée, ou l'avoir laissée expirer. Le prochain message coûte alors le
       * redémarrage du CLI et le rechargement du contexte, ce que l'utilisateur a
       * intérêt à savoir avant de se demander pourquoi la réponse tarde.
       */
      warm: boolean
      /**
       * Nombre de travaux de fond vivants pour cette conversation.
       *
       * Doublonne l'événement `background.updated` du journal, et pour la même raison
       * que `warm` : la sidebar suit des conversations qu'elle n'a pas ouvertes, donc
       * sans journal à replier. C'est un état de process, jamais persisté : une
       * conversation froide n'a plus de CLI, donc plus de travail de fond.
       */
      background: number
      /**
       * Nombre de boucles armées pour cette conversation.
       *
       * Doublonne `loops.updated` pour la même raison que `background` : la sidebar
       * doit distinguer une conversation au repos d'une conversation qui repartira
       * seule, sans avoir son journal à replier.
       */
      loops: number
      /**
       * Configuration sous laquelle la session tourne réellement, `null` à froid.
       *
       * Un réglage que le CLI ne sait pas changer en vol reste celui du lancement
       * jusqu'au redémarrage, alors que la valeur demandée est déjà enregistrée et
       * affichée : c'est le seul moyen de savoir que le tour en cours n'obéit pas encore
       * à ce qui est à l'écran. Envoyée entière plutôt que réduite au réglage qui pose
       * problème, les deux CLI n'ayant pas les mêmes ; le client compare et n'annonce
       * que ce qui diffère. À froid il n'y a rien à comparer : le prochain lancement
       * prendra la configuration enregistrée.
       */
      appliedConfig: AgentConfig | null
      /**
       * Dernier `seq` qui valait qu'on prévienne le lecteur, pour la même raison que les
       * trois précédents.
       *
       * Porté par le statut plutôt que par un flux propre : le moment qui intéresse la
       * sidebar est la fin du tour, pas chaque jeton. Un fil qui repasse au repos a fini
       * de produire, et c'est là que le point de non-lu doit apparaître. Le suivre
       * événement par événement le ferait clignoter pendant toute la réponse.
       *
       * Le `seq` brut du journal ne conviendrait pas : il avance encore après le départ
       * de tout le monde, quand la session se refroidit ou qu'un relevé d'usage tombe.
       */
      lastNotableSeq: number
      /**
       * Métriques de volume, relues en base à chaque diffusion.
       *
       * Portées par le statut pour la même raison que `lastNotableSeq`, et pour le même prix :
       * la ligne de conversation est déjà lue pour lui. Ce qui les fait bouger arrive en
       * fin de tour, moment où le statut change de toute façon.
       */
      metrics: ConversationMetrics
    }
  /**
   * Le CLI a proposé un titre pour la conversation. Poussé plutôt que redécouvert par
   * rafraîchissement : le titre arrive après la fin du tour, donc une invalidation
   * déclenchée sur ce même signal courrait après lui.
   */
  | { t: 'title'; conversationId: string; title: string }
  /**
   * Ce qu'une session fait en ce moment, `null` hors d'un tour. Poussé pour toute
   * conversation lisible, comme le statut, et au plus une fois par seconde et par
   * session : les lignes qui l'affichent n'ont que faire de chaque appel.
   */
  | { t: 'activity'; conversationId: string; activity: SessionActivity | null }
  /**
   * Un toast pour cet onglet visible : un CLI qui attend dans une autre conversation.
   * Seuls les onglets visibles le reçoivent ; les autres appareils ont la notification
   * système.
   */
  | { t: 'notify'; notification: InAppNotification }
  /**
   * Le contenu d'un dossier suivi a bougé sur le disque : le client relit ce niveau.
   *
   * Un chemin par message, la veille étant déjà amortie côté serveur : regrouper
   * demanderait de retarder les dossiers calmes derrière celui qui s'agite.
   *
   * Ce que le rafraîchissement de fin de tour ne voit pas passe par ici : un terminal
   * du panneau, un éditeur hors de Solera, une autre conversation sur le même
   * worktree.
   */
  | { t: 'tree-changed'; scope: WorkspaceScopeKind; id: string; path: string }
  /**
   * Le retard dépasse CATCHUP_THRESHOLD : le client doit recharger par la route REST
   * paginée plutôt que de recevoir le delta sur le socket.
   */
  | { t: 'catchup'; conversationId: string; fromSeq: number; toSeq: number }
  /**
   * La liste des projets ou des conversations a changé : le client la relit.
   *
   * Le signal ne décrit pas le changement. Suppressions, renommages, rangements et
   * réordonnancements se comptent en quelques-uns par minute, et la liste relue fait
   * foi sans qu'il faille tenir un delta par geste.
   */
  | { t: 'lists-changed' }
  /**
   * Les demandes d'agent qui attendent ce compte ont changé — une décision déposée,
   * tranchée ou échue, un rangement proposé ou accordé : la section « À décider » de la
   * colonne et la pastille de l'icône se relisent. Même raison que `lists-changed` de
   * ne rien décrire.
   */
  | { t: 'awaiting-changed' }
  | { t: 'pong' }
  | { t: 'error'; code: string; message: string; params?: Record<string, string | number> }

export const CATCHUP_THRESHOLD = 500
export const HEARTBEAT_INTERVAL_MS = 25_000
