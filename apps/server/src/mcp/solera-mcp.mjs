/**
 * Serveur MCP de Solera : rend au CLI ce que la plateforme sait et qu'il ignore.
 *
 * Un CLI redémarre amnésique à chaque conversation, alors que Solera garde le journal
 * de toutes les précédentes et le board du projet. Les outils exposés ici ouvrent cette
 * mémoire et cet état, cadrés au projet courant.
 *
 * **La frontière, et elle tient en une phrase : un agent raconte, propose, et ne défait
 * rien.** Ce qui l'oblige est donc moins une liste d'outils qu'une forme d'écriture.
 *
 * *Ce qu'il écrit directement est toujours un ajout* : notes de carte, messages entre
 * sessions, surveillances, cartes neuves — avec leur parente, leur échéance et leurs
 * blocages, puisqu'elles n'étaient le choix de personne —, sessions lancées, projets
 * déclarés. Et sur **sa propre** carte (#66) : une précision en fin de description, des
 * sous-tâches ajoutées ou cochées, le rattachement de la conversation lancée sans elle.
 * Une ligne de plus ne détruit rien et s'annule — une carte s'abandonne, un projet
 * s'archive, une case se décoche.
 *
 * *Ce qui défait le choix d'une personne passe par un clic*, et l'outil ne fait alors que
 * déposer une demande : `move_conversation` pour une conversation, qu'un déplacement
 * détacherait de son worktree et de sa carte ; `request_card_change` pour une carte qui
 * existe déjà, dont la colonne, la parente, l'échéance ou les blocages sont le choix
 * d'une personne. Le clic est ce qui rend ces gestes permis : accordé, le geste redevient
 * celui d'une personne, et c'est son nom qui part dans `card_moves`. C'est pourquoi
 * `request_card_change` n'a besoin d'aucune règle par sens de mouvement et accepte
 * `abandoned` comme le reste — le tabou visait l'acte, pas la proposition.
 *
 * *Ce qui demande l'avis d'une personne sans rien défaire* passe par `request_decision` :
 * l'agent dépose sa question et n'attend pas, la réponse lui revient en message. Rien
 * n'est écrit à la place de qui que ce soit ; c'est le temps d'une personne que l'outil
 * engage, d'où sa famille à part.
 *
 * *Trois écritures échappent à l'ajout sans pour autant demander un clic*, et il faut les
 * nommer parce qu'elles sont les seules. L'image du projet, qu'un agent pose ou remplace :
 * elle n'est la consigne ni le jugement de personne, et l'utilisateur la reprend d'un
 * clic. SOLERA.md, qu'un agent lit et réécrit comme il le ferait d'un fichier de
 * consignes du dépôt, à la demande de l'utilisateur, qui en voit la dernière main. Et
 * `move_card`, par lequel un agent range **sa propre** carte entre « à faire », « à
 * préciser », « en cours » et « à vérifier » (#86, #66) : ces étapes disent où en est le
 * travail, pas ce qu'il vaut, et se reprennent d'un geste. Une carte en « terminé » ou « abandonné » ne
 * bouge pas par lui, ni vers ces colonnes ni hors d'elles : ce sont des verdicts, et ils
 * restent à `request_card_change`.
 *
 * *Ce qui reste interdit, sans demande possible* : réécrire la description d'une carte,
 * et supprimer une carte. Un compte rendu de session effacerait la consigne qu'il était
 * censé suivre, et il n'y a pas de clic qui rende cela acceptable ; c'est pourquoi
 * `append_card_description` n'écrit qu'en fin, dans sa section, et refuse si une
 * personne a changé le texte depuis qu'il l'a lu. Une carte sans objet s'abandonne, par
 * une demande. Et Solera ne crée ni ne supprime jamais de
 * dossier : l'agent fait son `mkdir` lui-même, avec ses propres outils.
 *
 * Ces outils se découpent en **familles d'autorisation**, dont le critère d'ouverture est
 * écrit en tête de `packages/protocol/src/agent-config.ts`. Elles arrivent ici en
 * variables d'environnement, et une famille refusée retire ses outils du catalogue plutôt
 * que de les refuser à l'appel.
 *
 * Un message entre sessions n'est que déposé ici. Ce process n'a que la base, il ne
 * tient aucun runner : c'est le daemon qui le remet, en l'injectant dans le tour en
 * cours du destinataire ou en le réveillant (`apps/server/src/sessions/session-relay.ts`).
 *
 * En `.mjs` plutôt qu'en TypeScript compilé, comme la sonde : le process est lancé par
 * le CLI, pas par Solera, et le garder hors du graphe de modules du serveur évite
 * qu'il n'embarque un jour la moitié de l'application par un import distrait. Sa seule
 * dépendance est `better-sqlite3`, déjà présente.
 *
 * Il lit la base directement, en lecture seule, plutôt que d'appeler l'API HTTP. Pas de
 * jeton à faire circuler, pas de port à ouvrir : l'environnement ne porte qu'une portée,
 * jamais un secret. Ce n'est pas une frontière de sécurité pour autant, l'agent ayant
 * déjà un shell et le fichier sur le disque ; c'est le même accès, en plus commode.
 *
 * Il démarre aussi dans un fil libre, une conversation qui n'appartient à aucun projet,
 * et n'expose alors qu'une poignée d'outils : ceux dont l'objet n'est pas un projet. Un
 * fil libre a une mémoire, celle de son compte, et SOLERA.md garde pour lui sa partie
 * globale ; le board, les sessions, le journal et les consignes de projet n'ont, eux,
 * rien à désigner. Le serveur ne part donc plus que sur la base : c'est `SOLERA_MCP_DB`
 * qui lui est indispensable, `SOLERA_MCP_PROJECT` qui est facultatif.
 *
 * Il a enfin un mode *global*, pour un client hors de Solera branché sur toute
 * l'instance : par `POST /api/v1/mcp` (`http/v1/mcp.ts`), ou lancé à la main sur la
 * machine (`docs/mcp.md`). Chaque outil y prend un paramètre `project`, `list_projects`
 * les énumère, les écritures sont au nom d'un compte et non d'une session, et l'on agit
 * sur une session existante comme l'utilisateur le ferait dans l'interface. Ce mode
 * s'ouvre par un drapeau, `SOLERA_MCP_GLOBAL=1`, et jamais par l'absence de projet,
 * qui est déjà le fil libre : une session mal lancée ne doit pas pouvoir s'ouvrir sur
 * toute l'instance pour une variable oubliée.
 */
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path'
import Database from 'better-sqlite3'

const DB_PATH = process.env.SOLERA_MCP_DB
/** Mode global : aucun projet imposé, chaque appel nomme le sien (voir l'en-tête). */
const GLOBAL = process.env.SOLERA_MCP_GLOBAL === '1'
/**
 * Projet de la conversation, ou null pour un fil libre : voir l'en-tête.
 *
 * En mode global, posé au début de chaque appel d'outil d'après son paramètre
 * `project`, les appels étant traités un par un pour que deux ne se marchent pas dessus.
 */
let PROJECT_ID = GLOBAL ? null : process.env.SOLERA_MCP_PROJECT || null
/** Exclue des résultats : sans ça l'agent se relit lui-même et tourne en rond. */
const CURRENT_CONVERSATION = process.env.SOLERA_MCP_CONVERSATION ?? ''
/**
 * Dossier de mémoire — du projet, ou du compte pour un fil libre — partagé avec la
 * mémoire automatique de Claude.
 *
 * **Vide quand la famille « Mémoire » est refusée**, et c'est le seul signal : les trois
 * outils `*_memory` ne sont alors pas listés du tout. Pas de drapeau séparé, parce qu'un
 * drapeau et un chemin pourraient se contredire — un outil listé qui n'a nulle part où
 * écrire est pire que pas d'outil.
 */
let MEMORY_DIR = GLOBAL ? '' : (process.env.SOLERA_MCP_MEMORY ?? '')
/**
 * Mode global : la racine de la mémoire, d'où `MEMORY_DIR` se déduit à chaque appel,
 * celle du projet visé ou celle du compte. À défaut, `memory/` à côté de la base, comme
 * le daemon ; **vide quand la mémoire est refusée**, comme `MEMORY_DIR` ailleurs.
 */
const MEMORY_ROOT = GLOBAL ? (process.env.SOLERA_MCP_MEMORY ?? (DB_PATH ? join(dirname(DB_PATH), 'memory') : '')) : ''
/** Mode global : le compte au nom duquel écrire, ou à défaut le seul compte de la base. */
const USER_NAME = process.env.SOLERA_MCP_USER ?? ''
/**
 * Mode global : projets permis, identifiants séparés par des virgules ; vide, tous ceux
 * que le compte voit. C'est la liste blanche d'un jeton d'API, posée par le relais du serveur.
 */
const ALLOWED_PROJECTS = (process.env.SOLERA_MCP_PROJECTS ?? '')
  .split(',')
  .map((id) => id.trim())
  .filter(Boolean)
/**
 * Portée de rangement, accordée conversation par conversation : à faux, les deux outils
 * ne sont pas listés du tout. Annoncer un outil qu'on refusera ensuite ferait lire son
 * refus comme un échec du modèle.
 */
const FILING = process.env.SOLERA_MCP_FILING === '1'

/**
 * Portée de rangement de carte, accordée conversation par conversation : à faux,
 * `request_card_change` n'est pas listé du tout.
 *
 * Distincte de `FILING` et pas une part de lui : ranger un projet agit au-dessus du
 * projet, proposer le déplacement d'une carte défait un choix qu'une personne a posé
 * dedans. Le critère qui sépare les familles est en tête de
 * `packages/protocol/src/agent-config.ts`.
 */
const CARD_FILING = process.env.SOLERA_MCP_CARD_FILING === '1'

/**
 * Portée « Décisions », accordée conversation par conversation : à faux,
 * `request_decision` n'est pas listé du tout. Le délai maximal, lui, est relu par le
 * daemon dans la configuration de la session : ce process n'a rien à en savoir.
 */
const DECISIONS = process.env.SOLERA_MCP_DECISIONS === '1'

/**
 * `propose_cards`, réglé depuis #120 comme les autres demandes à Solera : à faux, l'outil
 * n'est pas listé. Une session de découpage (#70) l'a toujours, c'est son seul objet.
 */
const PROPOSE_CARDS = process.env.SOLERA_MCP_PROPOSE_CARDS === '1'

/**
 * Le fichier d'état du Storybook du design system lié, que le daemon tient à jour
 * (`apps/server/src/design-system/storybooks.ts`) : son adresse, ou son échec.
 *
 * **Vide quand le projet n'a pas de DS**, et les trois outils du design system ne sont
 * alors pas listés. Ce process ne lance rien lui-même : un Storybook par DS, partagé par
 * toutes les sessions qui le lient, ne peut être tenu que par le daemon.
 */
const DESIGN_SYSTEM_STATE = process.env.SOLERA_MCP_DESIGN_SYSTEM ?? ''

/**
 * La session voit les lecteurs de l'hôte sous `/mnt/<lecteur>` : elle tourne dans un
 * conteneur, sous Windows natif, et ce process sur l'hôte (#153). Les chemins qu'il lui
 * rend, et ceux qu'il en reçoit, se traduisent alors comme le daemon les monte
 * (`containerPathOf` et `hostPathOf`, `environments/devcontainer/paths.ts`).
 */
const MOUNTED_DRIVES = process.env.SOLERA_MCP_MOUNTED_DRIVES === '1'

/** Un chemin de l'hôte tel que la session le voit : `C:\…` devient `/mnt/c/…`. */
function seenPath(onHost) {
  if (!MOUNTED_DRIVES || typeof onHost !== 'string') return onHost
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(onHost)
  if (!drive) return onHost
  return posix.join('/mnt', drive[1].toLowerCase(), ...(drive[2] ?? '').split(/[\\/]/).filter(Boolean))
}

/** L'inverse : un chemin que la session donne, tel que l'hôte le lit ; tel quel hors de `/mnt/<lecteur>`. */
function hostPath(seen) {
  if (!MOUNTED_DRIVES || typeof seen !== 'string') return seen
  const mounted = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(posix.normalize(seen))
  if (!mounted) return seen
  return win32.join(`${mounted[1].toUpperCase()}:\\`, ...(mounted[2] ?? '').split('/').filter(Boolean))
}

/** Un Storybook froid démarre en quelques secondes ; un gros DS, en une minute. */
const DESIGN_SYSTEM_WAIT_MS = 90_000

/** Au-delà, le fil ne tient plus dans un contexte sans en chasser le travail en cours. */
const MAX_THREAD_CHARS = 20000

/**
 * Part du budget qu'un seul message peut prendre.
 *
 * Un quart et non une valeur fixe basse : une session de vérification tient parfois
 * toute entière dans son dernier message, et un plafond serré coupait exactement la
 * conclusion qu'on venait chercher. Un quart laisse passer un rapport de plusieurs
 * milliers de caractères sans qu'un seul message puisse monopoliser un long fil.
 */
const MAX_MESSAGE_CHARS = Math.floor(MAX_THREAD_CHARS / 4)

/**
 * Fenêtre par défaut de `list_sessions`.
 *
 * Quinze minutes répond à « qui travaille en ce moment », qui est la question posée dans
 * la plupart des cas. Un défaut plus large inviterait à tout ramener à chaque appel ;
 * un modèle qui veut savoir sur quoi on a travaillé aujourd'hui demande vingt-quatre
 * heures de lui-même.
 */
const RECENT_MINUTES = 15

/**
 * Fenêtre par défaut de `find_file_edits`.
 *
 * Plus large que celle des sessions : une modification non commitée reste dans l'arbre
 * après la fin de la session qui l'a faite, et c'est justement quand plus rien ne tourne
 * qu'on cherche d'où elle vient. Bornée quand même, et c'est le point : le journal garde
 * les éditions indéfiniment, y compris celles commitées depuis des jours, qui
 * n'expliquent plus rien de l'état de l'arbre et feraient passer une session close pour
 * une session en train d'écrire.
 */
const EDIT_MINUTES = 120

/** Plafond de couples session-fichier rendus, annoncé quand il mord. */
const EDIT_ROW_LIMIT = 40

/**
 * Libellés des colonnes du board, en clair.
 *
 * Les valeurs stockées (`todo`, `in_progress`) sont des identifiants, pas de la langue :
 * les rendre telles quelles obligerait le modèle à deviner que `review` veut dire « à
 * relire par un humain » et non « en cours de relecture par un agent ».
 */
const COLUMN_LABELS = {
  todo: 'à faire',
  in_progress: 'en cours',
  review: 'à vérifier',
  done: 'terminé',
  abandoned: 'abandonné',
}

/** Au-delà, le board pèse plus qu'il n'oriente. Annoncé quand il mord. */
const CARD_LIMIT = 40

/**
 * Cartes qu'une seule demande de changement peut porter.
 *
 * Une liste existe pour le cas qui a ouvert la carte #54 — treize cartes finies restées
 * en « en cours » — et vingt la couvre largement. Au-delà, ce n'est plus une proposition
 * qu'une personne relit avant de cliquer, c'est un lot qu'elle accorde sans le lire.
 */
const MAX_CARD_CHANGES = 20

/**
 * Les colonnes où `move_card` range la carte de la conversation, sans clic. Doit rester
 * d'accord avec `AGENT_CARD_COLUMNS` de `apps/server/src/sessions/agent-requests.ts`,
 * qui en est l'autorité.
 */
const AGENT_CARD_COLUMNS = ['todo', 'in_progress', 'review']

/**
 * Ce que `move_card` accepte : ces colonnes, plus « à préciser », un état de « à faire ».
 * D'accord avec `AGENT_CARD_TARGETS` du même fichier du daemon.
 */
const AGENT_CARD_TARGETS = [...AGENT_CARD_COLUMNS, 'to_clarify']

/**
 * Bornes des gestes sur la carte, d'accord avec `apps/server/src/sessions/card-gestures.ts`,
 * qui les tient. Ici pour les dire à l'agent.
 */
const MAX_PRECISION_CHARS = 4000
const MAX_SUBTASKS = 30
/** D'accord avec `MAX_DRAFT_CARDS` de `packages/protocol/src/card-draft.ts`. */
const MAX_DRAFT_CARDS = 20

/** Une description entière peut faire des pages ; le board n'en rend qu'un aperçu. */
const CARD_EXCERPT_CHARS = 160

/**
 * Taille maximale d'un message entre sessions.
 *
 * Il arrive dans le contexte du destinataire sans qu'il l'ait demandé, au milieu de son
 * propre travail : c'est un mot glissé à un collègue, pas un rapport. Ce qui demande plus
 * se met dans un fichier, ou se lit par read_conversation.
 */
const MAX_PEER_MESSAGE_CHARS = 4000

/**
 * Combien de temps un outil attend que le daemon ait traité sa demande.
 *
 * Lancer une session démarre un CLI, et parfois un worktree avant lui : quelques
 * secondes d'ordinaire, davantage sur une machine chargée. Passé ce délai, l'agent
 * apprend que la demande court toujours plutôt que de rester suspendu.
 */
const REQUEST_WAIT_MS = {
  start_session: 90000,
  create_card: 15000,
  list_models: 30000,
  schedule_task: 30000,
  create_project: 15000,
  // Le temps que le daemon valide et dépose la demande, pas celui que l'utilisateur met
  // à l'accorder : l'outil rend la main dès que la demande est posée.
  move_conversation: 15000,
  // Une clôture (#69) juge les worktrees de la carte et lit sa PR sur la forge avant de
  // déposer : quelques secondes de git et un appel à `gh`.
  request_card_change: 60000,
  move_card: 15000,
  append_card_description: 15000,
  edit_subtasks: 15000,
  promote_subtask: 15000,
  link_card: 15000,
  relate_cards: 15000,
  propose_cards: 15000,
  rename_session: 15000,
  request_decision: 15000,
  // Lire la PR sur la forge, puis démarrer le CLI de la session de revue.
  request_review: 90000,
  submit_review: 15000,
  // `git worktree add` extrait tout l'arbre : quelques secondes sur un gros dépôt.
  create_worktree: 60000,
  // Le premier calcul d'avancement lance plusieurs git par arbre.
  list_worktrees: 30000,
  // Mode global : remettre un message peut démarrer le CLI d'une session au repos.
  message_session: 30000,
  interrupt_session: 15000,
  reply_session: 15000,
  register_action: 15000,
  remove_action: 20000,
  // Démarrer une unité systemd, puis attendre de voir si elle tient.
  run_action: 30000,
}

/**
 * Bornes d'une action de projet, d'accord avec `MAX_ACTION_LABEL_CHARS` et
 * `MAX_ACTION_COMMAND_CHARS` du protocole (`packages/protocol/src/actions.ts`). Le
 * daemon revalide tout : elles ne servent ici qu'à rédiger les descriptions.
 */
const MAX_ACTION_LABEL_CHARS = 60
const MAX_ACTION_COMMAND_CHARS = 4000
const REQUEST_POLL_MS = 200

/** Doit rester d'accord avec `MAX_SESSION_TITLE_CHARS` du protocole (`session-title.ts`). */
const MAX_SESSION_TITLE_CHARS = 60

/** Doit rester d'accord avec `MAX_LAUNCH_PROMPT_CHARS` de `agent-requests.ts`. */
const MAX_LAUNCH_PROMPT_CHARS = 20000

/**
 * Bornes d'une tâche planifiée, d'accord avec `MAX_SCHEDULE_PROMPT_CHARS` et
 * `DEFAULT_SCHEDULE_DURATION_MINUTES` du protocole, et avec `MIN_AGENT_SCHEDULE_MINUTES`
 * de `apps/server/src/sessions/agent-requests.ts`. Le daemon revalide tout : elles ne
 * servent ici qu'à rédiger les descriptions.
 */
const MAX_SCHEDULE_PROMPT_CHARS = 20000
const DEFAULT_SCHEDULE_DURATION_MINUTES = 30
const MIN_AGENT_SCHEDULE_MINUTES = 15
/**
 * Vérification avant le tour, d'accord avec `CHECK_SKIP_EXIT_CODE`,
 * `MAX_CHECK_SCRIPT_CHARS` et `DEFAULT_CHECK_TIMEOUT_SECONDS` du protocole.
 */
const CHECK_SKIP_EXIT_CODE = 10
const MAX_CHECK_SCRIPT_CHARS = 20000
const DEFAULT_CHECK_TIMEOUT_SECONDS = 120

/** Messages rendus par read_session_messages, les plus récents. */
const PEER_HISTORY_LIMIT = 20

/**
 * Garde-fous du relais, pour prévenir l'expéditeur dès l'envoi qu'un message sera
 * retenu plutôt que de le lui laisser découvrir.
 *
 * Doivent rester d'accord avec `apps/server/src/sessions/session-relay.ts`, qui seul
 * décide ; ce module ne peut pas l'importer, étant hors du graphe de modules du serveur.
 */
const MAX_HOPS = 6
const WAKES_PER_HOUR = 6

/**
 * Plafond d'une image de projet, et tri de ce qui en est une.
 *
 * Doivent rester d'accord avec `MAX_PROJECT_IMAGE_BYTES` du protocole et avec
 * `apps/server/src/projects/image.ts`, que ce module ne peut pas importer.
 */
const MAX_PROJECT_IMAGE_BYTES = 1024 * 1024
/**
 * Plafond d'un artefact : celui des pièces jointes (`MAX_ATTACHMENT_BYTES`, protocole).
 * Recopié ici, le process n'important rien du protocole ; le serveur refuse de toute façon
 * au-delà, ce contrôle ne fait que donner le refus avant d'avoir lu le fichier.
 */
const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024
/**
 * Où remettre les octets d'un artefact, et de quel jeton : posés par le relais du serveur pour
 * une session. Vides ailleurs, et `share_artifact` n'est alors pas au catalogue.
 */
const ARTIFACT_URL = process.env.SOLERA_MCP_URL ?? ''
const ARTIFACT_TOKEN = process.env.SOLERA_MCP_TOKEN ?? ''

function sniffProjectImage(buffer) {
  const head = buffer.subarray(0, 4).toString('latin1')
  if (head === '\x89PNG') return 'image/png'
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (head === 'GIF8') return 'image/gif'
  if (head === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (!buffer.includes(0) && /<svg[\s>]/i.test(buffer.subarray(0, 4096).toString('utf8'))) {
    return 'image/svg+xml'
  }
  return null
}

/** Plafond d'une partie de SOLERA.md, d'accord avec `MAX_INSTRUCTIONS_CHARS` du protocole. */
const MAX_INSTRUCTIONS_CHARS = 40000

/**
 * Mémoire du projet. Doivent rester d'accord avec `memoryFileSchema`, `MEMORY_INDEX_FILE`
 * et `MAX_MEMORY_FILE_CHARS` du protocole, et avec `apps/server/src/memory/store.ts`.
 */
const MEMORY_INDEX = 'MEMORY.md'
const MEMORY_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\.md$/
const MAX_MEMORY_FILE_CHARS = 100000

/** Doit rester d'accord avec `REPO_INSTRUCTION_FILES` du protocole. */
const REPO_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md']

const log = (msg) => process.stderr.write(`[solera-mcp] ${msg}\n`)
const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`)

if (!DB_PATH) {
  log('SOLERA_MCP_DB est requis')
  process.exit(1)
}

if (GLOBAL && (process.env.SOLERA_MCP_PROJECT || CURRENT_CONVERSATION)) {
  log("SOLERA_MCP_GLOBAL exclut SOLERA_MCP_PROJECT et SOLERA_MCP_CONVERSATION : le mode global sert un client hors session, pas une conversation")
  process.exit(1)
}

const db = new Database(DB_PATH, { readonly: true, fileMustExist: true })

/**
 * Le compte du mode global, résolu une fois au démarrage : nommé par l'environnement,
 * ou le seul compte de la base, cas de la plupart des instances. Sans lui, pas d'auteur
 * pour une carte ou une session lancée : on s'arrête tout de suite plutôt que de refuser
 * chaque écriture.
 */
const USER = GLOBAL ? resolveUser() : null
function resolveUser() {
  const columns = 'id, username, display_name AS displayName, is_admin AS admin'
  if (USER_NAME) {
    const row = db.prepare(`SELECT ${columns} FROM users WHERE username = ?`).get(USER_NAME)
    if (!row) {
      log(`aucun compte « ${USER_NAME} » (SOLERA_MCP_USER)`)
      process.exit(1)
    }
    return row
  }
  const rows = db.prepare(`SELECT ${columns} FROM users ORDER BY created_at LIMIT 2`).all()
  if (rows.length !== 1) {
    log(rows.length === 0 ? 'aucun compte dans la base' : 'plusieurs comptes : SOLERA_MCP_USER doit en nommer un')
    process.exit(1)
  }
  return rows[0]
}

/**
 * Connexion d'écriture, ouverte au premier besoin et gardée ensuite.
 *
 * Séparée de la connexion de lecture, qui reste en lecture seule : la quasi-totalité de
 * ce serveur observe, et un seul outil écrit. Deux handles rendent cette asymétrie
 * visible et empêchent qu'une requête de lecture mal écrite touche quoi que ce soit.
 *
 * Le `busy_timeout` compte : le daemon écrit son journal en continu pendant que l'agent
 * travaille, et sans attente une note de carte échouerait au premier chevauchement.
 * Même valeur que la connexion du serveur, dans `packages/db`.
 */
let writable = null
function writeDb() {
  if (!writable) {
    writable = new Database(DB_PATH, { fileMustExist: true })
    writable.pragma('busy_timeout = 5000')
    writable.pragma('foreign_keys = ON')
  }
  return writable
}

const ALL_TOOLS = [
  {
    name: 'search_history',
    description:
      "Cherche dans les conversations passées de ce projet sur Solera, celles menées avec ce CLI comme avec les autres. Rend une liste de conversations avec un extrait, pas leur contenu : utiliser read_conversation ensuite pour en lire une. Appelle cet outil avant de conclure qu'un sujet est neuf, quand une décision semble avoir déjà été prise, quand un bug ressemble à du déjà-vu, ou quand l'utilisateur fait référence à un travail antérieur.",
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Mots à chercher. Recherche plein texte sur le corps des messages.',
        },
        limit: {
          type: 'integer',
          description: 'Nombre maximum de conversations rendues. 10 par défaut, 50 au plus.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'read_conversation',
    description:
      "Lit le fil d'une conversation passée de ce projet, identifiée par le `id` rendu par search_history. Rend les messages de l'utilisateur et de l'agent, sans les appels d'outils. D'un fil trop long pour tenir d'un coup, rend la demande initiale et la fin, en annonçant combien de messages ont été élidés et comment les lire.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Identifiant rendu par search_history ou list_sessions, nu ou sous sa forme session:<id>.' },
        before: {
          type: 'integer',
          description:
            "Remonte dans le fil : rend la tranche qui précède ce numéro de message, tel qu'annoncé par un appel précédent. Omettre pour lire la demande et la fin.",
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'list_sessions',
    description:
      "Liste les conversations de ce projet qui travaillent en ce moment, et celles qui ont travaillé récemment, avec leur worktree, la branche où il se trouve et son nombre de fichiers modifiés. Appelle cet outil avant d'ouvrir un chantier, pour vérifier qu'une autre session n'est pas déjà dessus, et avant toute manipulation de l'arbre de travail git : une autre conversation peut l'avoir laissé sur sa propre branche.",
    inputSchema: {
      type: 'object',
      properties: {
        within_minutes: {
          type: 'integer',
          description:
            "Fenêtre de « récemment », en minutes. 15 par défaut. Élargir à 1440 pour voir le travail de la journée. Les conversations qui travaillent en ce moment sont rendues quelle que soit la fenêtre.",
        },
      },
    },
  },
  {
    name: 'find_file_edits',
    description:
      "Dit quelle autre session a modifié un fichier, et ce qu'elle fait maintenant. Appelle cet outil quand tu trouves dans l'arbre de travail des modifications que tu n'as pas faites, avant de les annuler, de les contourner ou d'abandonner le tour : elles viennent souvent d'une session qui travaille en ce moment sur le même arbre, et la réponse dit si elle est encore active. Sans `path`, rend les fichiers récemment modifiés par les autres sessions du même arbre.",
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            "Chemin du fichier, relatif au répertoire de travail. À défaut de correspondance exacte, un fichier de même nom ailleurs est rendu, avec son chemin réel. Omettre pour voir tous les fichiers récemment modifiés.",
        },
        within_minutes: {
          type: 'integer',
          description:
            "Fenêtre de recherche, en minutes. 120 par défaut. Élargir si la réponse est vide alors qu'une modification inexpliquée est bien là : les éditions restent dans le journal indéfiniment, mais celles d'hier n'expliquent en général plus l'état de l'arbre.",
        },
      },
    },
  },
  {
    name: 'list_cards',
    description:
      "Liste le board de ce projet : les cartes, c'est-à-dire le travail à faire, en cours, à vérifier ou terminé. Une carte est un chantier, distinct des conversations qui l'exécutent : elle leur survit et en porte plusieurs. Appelle cet outil avant d'ouvrir un sujet neuf, pour vérifier que ce qu'on te demande n'est pas déjà décrit dans une carte, et quand l'utilisateur cite une carte par son numéro (`#12`). Rend un résumé par carte — son échéance, sa parente, si c'est un jalon et son état dans « à faire » (non acceptée, à préciser) compris —, pas les descriptions entières : utiliser read_card ensuite pour en lire une.",
    inputSchema: {
      type: 'object',
      properties: {
        column: {
          type: 'string',
          enum: ['todo', 'in_progress', 'review', 'done', 'abandoned'],
          description:
            "Ne rendre que cette colonne. Omettre pour tout le board, terminé et abandonné compris.",
        },
      },
    },
  },
  {
    name: 'read_card',
    description:
      "Lit une carte de ce projet en entier : sa description, son échéance, sa carte parente et ses enfants, ses pièces jointes avec leurs chemins locaux, la colonne où elle est posée, les sessions qui l'ont déjà traitée, les cartes qui la bloquent ou qu'elle bloque, celles qui lui sont liées ou en sont des doublons, et celles qui la citent. Appelle cet outil quand une carte t'est assignée ou citée, avant de commencer : la description dit ce qui est attendu, les sessions passées disent ce qui a déjà été tenté, et une carte bloquée par une autre ne s'ouvre pas avant elle. Sur ta propre carte, tu ranges seul (move_card), tu complètes la description (append_card_description) et tu coches les sous-tâches (edit_subtasks) ou en promeus une en carte sœur (promote_subtask) ; sur n'importe quelle carte, tu poses les liens « liée à » et « doublon de » (relate_cards). L'échéance, la parente, les blocages et la colonne d'une carte existante sont, eux, le choix d'une personne : tu en proposes le changement avec request_card_change.",
    inputSchema: {
      type: 'object',
      properties: {
        number: {
          type: 'integer',
          description: "Numéro de la carte, tel qu'il s'écrit après le `#`.",
        },
      },
      required: ['number'],
    },
  },
  {
    name: 'add_card_note',
    description:
      "Ajoute une note au fil d'une carte, par défaut celle que traite cette conversation. Sert à laisser aux sessions suivantes ce qu'elles ne pourront pas redécouvrir seules : ce qui a été fait et où en est le travail, ce qui a été essayé sans marcher et pourquoi, une décision prise en route, une contrainte trouvée dans le code. Appelle cet outil en fin de travail, et avant toute interruption longue. N'y recopie pas ce que le dépôt dit déjà, ni ce que `git log` raconte : une note utile est celle qui aurait fait gagner du temps si on l'avait lue au début. Sur une autre carte, avec `card`, pour ce que tu as appris qui la concerne : une contrainte qu'elle devra respecter, un travail que tu as fait et dont elle dépend. Les notes s'ajoutent et ne s'effacent pas ; elles ne remplacent pas la description de la carte, qui appartient à la personne qui l'a écrite.",
    inputSchema: {
      type: 'object',
      properties: {
        card: {
          type: 'integer',
          description: "Numéro de la carte, tel qu'il s'écrit après le `#`. Omettre pour la carte de cette conversation.",
        },
        body: {
          type: 'string',
          description:
            "Texte de la note, en markdown. Quelques phrases ou une courte liste, pas un rapport : elle sera relue en entier au début de chaque session suivante.",
        },
      },
      required: ['body'],
    },
  },
  {
    name: 'move_card',
    description:
      "Range la carte de cette conversation, sans demander : à faire (todo), à préciser (to_clarify), en cours (in_progress) ou à vérifier (review). Fais-le de toi-même quand ton travail change d'étape — « à préciser » quand la carte ne dit pas assez pour écrire du code et que tu poses tes questions (laisse-les aussi en note avec add_card_note), « en cours » quand tu reprends, « à vérifier » quand tu as fini et qu'une personne doit relire (une PR ouverte, par exemple). « À préciser » n'est pas une colonne mais un état de « à faire » : la carte y retourne, et en ressort quand tu la passes en cours. Seulement ta carte : « terminé » et « abandonné » sont des verdicts qu'une personne pose, et une carte qui y est ne bouge plus. Pour ceux-là, ou pour la carte d'une autre session, propose le changement avec request_card_change. Le déplacement laisse une note sur la carte, signée de cette session.",
    inputSchema: {
      type: 'object',
      properties: {
        column: {
          type: 'string',
          enum: AGENT_CARD_TARGETS,
          description: 'Où la ranger : todo (à faire), to_clarify (à préciser), in_progress (en cours) ou review (à vérifier).',
        },
        reason: {
          type: 'string',
          description: "Pourquoi, en une phrase, ajoutée à la note : « PR #34 ouverte », par exemple. Facultatif.",
        },
      },
      required: ['column'],
    },
  },
  {
    name: 'create_card',
    description:
      "Ouvre une carte dans la colonne « à faire » du board de ce projet, complète d'un coup : sa parente, son échéance, ses sous-tâches et ses liens « bloque ». Sert à noter un travail qui sort du sujet de cette conversation, pour qu'il ne se perde pas — un bug croisé en route, une dette repérée, une suite que l'utilisateur a évoquée —, et à découper un chantier : une carte enfant de la tienne (`parent`) pour une étape qui mérite sa propre session. C'est le geste par défaut pour ce que tu découvres seul ; ne lance une session (start_session) que si l'utilisateur l'a demandé. Appelle list_cards avant, pour ne pas doubler une carte qui existe. Une sous-tâche cochable est un petit pas de la même session ; une carte enfant, un travail à part.",
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Titre court, à la manière d\'un ticket : ce qu\'il faut faire, pas ce qu\'on a vu.',
        },
        description: {
          type: 'string',
          description:
            "Description en markdown, compréhensible sans ce fil : symptôme, fichiers et lignes en cause, comment reproduire, piste de correction si tu en as une. `#12` cite une autre carte.",
        },
        parent: {
          type: 'integer',
          description: "Numéro de la carte parente, dont celle-ci est une partie. Une carte ouverte seulement.",
        },
        due: {
          type: 'string',
          description: "Échéance, au format AAAA-MM-JJ. Seulement si l'utilisateur en a donné une, ou si la parente en a une que celle-ci doit tenir.",
        },
        subtasks: {
          type: 'array',
          items: { type: 'string' },
          description: `Sous-tâches cochables, une ligne chacune, ${MAX_SUBTASKS} au plus. Ajoutées en fin de description.`,
        },
        blocks: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Numéros des cartes que celle-ci empêche d’avancer : elles ne s’ouvrent pas avant elle.',
        },
        blocked_by: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Numéros des cartes qui doivent être finies avant celle-ci.',
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'append_card_description',
    description:
      "Complète la description de la carte de cette conversation, sans réécrire ce qui précède : ton texte part en fin, dans une section « Précisions », daté et signé de cette session, et une note sur la carte le dit. Sert quand le cahier des charges a bougé en route — une réponse de l'utilisateur qui tranche une question, une contrainte découverte qui change ce qui est attendu — et que la session suivante doit le lire dans la description plutôt que de le chercher dans les notes. Pas pour un compte rendu de ce que tu as fait : c'est le rôle de add_card_note. Le texte d'origine appartient à qui l'a écrit, et tu n'y touches pas.",
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: `Ce qu'il faut ajouter, en markdown, ${MAX_PRECISION_CHARS} caractères au plus. Écrit pour être lu sans ce fil.`,
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'edit_subtasks',
    description:
      "Coche, décoche ou ajoute des sous-tâches — les cases `- [ ]` de la description — sur la carte de cette conversation. Coche au fur et à mesure que tu les termines : c'est la barre d'avancement que l'utilisateur voit sur le board. Désigne-les par leur libellé, tel que read_card le montre. Les ajouts vont sous la dernière case, ou dans une section « Sous-tâches » s'il n'y en a pas, et une note sur la carte le dit.",
    inputSchema: {
      type: 'object',
      properties: {
        check: { type: 'array', items: { type: 'string' }, description: 'Libellés des sous-tâches à cocher.' },
        uncheck: { type: 'array', items: { type: 'string' }, description: 'Libellés des sous-tâches à décocher.' },
        add: { type: 'array', items: { type: 'string' }, description: 'Sous-tâches à ajouter, non cochées, une ligne chacune.' },
      },
    },
  },
  {
    name: 'promote_subtask',
    description:
      "Promeut une sous-tâche de la carte de cette conversation en carte à part entière, quand elle se révèle trop grosse pour cette session : une carte sœur, sous la même parente, que start_session pourra confier à une autre session. La ligne devient `- [ ] #N libellé`, et sa case se cochera seule quand #N sera terminée. Par défaut, la nouvelle carte bloque la tienne, puisque ta carte attendait cette sous-tâche ; `blocks: false` si ce n'est pas le cas. Pour un petit pas, garde la case : une carte coûte une session.",
    inputSchema: {
      type: 'object',
      properties: {
        subtask: { type: 'string', description: 'Le libellé de la sous-tâche, tel que read_card le montre.' },
        title: { type: 'string', description: 'Le titre de la nouvelle carte, quand le libellé n’en fait pas un bon. Par défaut, le libellé.' },
        blocks: { type: 'boolean', description: 'Vrai par défaut : la nouvelle carte bloque la tienne.' },
      },
      required: ['subtask'],
    },
  },
  {
    name: 'link_card',
    description:
      "Rattache cette conversation à une carte du board, quand elle a été lancée sans carte et qu'une carte décrit bien son travail : l'utilisateur te le dit, ou list_cards en montre une dont c'est exactement le sujet. La carte passe en « en cours » si elle était « à faire », et ses notes, move_card et append_card_description deviennent les tiens. Seulement si la conversation n'a pas de carte : en changer se fait dans l'interface. Dans le doute, demande plutôt que de choisir.",
    inputSchema: {
      type: 'object',
      properties: {
        card: { type: 'integer', description: "Numéro de la carte, tel qu'il s'écrit après le `#`." },
      },
      required: ['card'],
    },
  },
  {
    name: 'relate_cards',
    description:
      "Pose ou retire un lien informatif entre deux cartes du projet : `related` (« liée à », dans les deux sens) quand l'une éclaire l'autre — même sujet vu d'un autre angle, une décision prise dans l'une qui touche l'autre ; `duplicate_of` (« doublon de ») quand `card` demande la même chose que `target`, l'originale. Ces liens ne changent ni l'ordre du travail ni la colonne : tu les poses seul, sur n'importe quelle carte, et une note sur `card` le dit. Pas pour dire qu'une carte attend une autre : c'est un lien « bloque », que tu proposes avec request_card_change. Un doublon n'est pas clos par ce lien : la fiche propose à l'utilisateur de l'abandonner.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['related', 'duplicate_of'], description: '`related` pour « liée à », `duplicate_of` pour « doublon de ».' },
        target: { type: 'integer', description: "Numéro de l'autre carte ; pour `duplicate_of`, l'originale." },
        card: { type: 'integer', description: 'Numéro de la carte de départ ; pour `duplicate_of`, la copie. Par défaut, la carte de cette conversation.' },
        remove: { type: 'boolean', description: 'Vrai pour retirer le lien au lieu de le poser.' },
      },
      required: ['kind', 'target'],
    },
  },
  {
    name: 'propose_cards',
    description:
      "Propose un découpage en cartes, **sans rien créer** : un brouillon — une parente et des cartes enfants, avec leurs descriptions, sous-tâches et dépendances — s'affiche dans cette conversation comme un bloc que l'utilisateur corrige (renommer, retirer une carte ou un lien) puis valide d'un clic. C'est ce clic qui crée tout, et tu reçois alors un message avec les numéros. Sert quand l'utilisateur te dicte un chantier à découper, ou qu'une carte se révèle trop grosse pour une seule session. Avant : list_cards et read_card sur les cartes proches, pour ne pas doubler ce qui existe (cite-les dans `related` plutôt que de les recréer), et lis le code concerné. Pour une correction demandée dans le fil, redépose un brouillon **entier** : il remplace celui qui attendait. Ne crée pas ces cartes toi-même avec create_card.",
    inputSchema: {
      type: 'object',
      properties: {
        parent: {
          type: 'integer',
          description:
            "Numéro d'une carte existante, ouverte, sous laquelle ranger les cartes. Par défaut, la carte d'où le découpage est parti, s'il y en a une ; 0 pour aucune parente.",
        },
        milestone: {
          type: 'object',
          description: 'Une parente neuve, créée avec les cartes : le jalon du chantier. À la place de `parent`.',
          properties: {
            title: { type: 'string', description: 'Le nom du jalon.' },
            description: { type: 'string', description: 'Ce que le jalon vise, en markdown : la cible, ce qui est décidé, ce qui reste ouvert.' },
            due: { type: 'string', description: "Échéance au format AAAA-MM-JJ, seulement si l'utilisateur en a donné une." },
          },
          required: ['title'],
        },
        cards: {
          type: 'array',
          description: `Les cartes, de 1 à ${MAX_DRAFT_CARDS}, dans l'ordre où elles se liront. Une carte est un travail d'une session : une PR. Les petits pas vont en sous-tâches.`,
          items: {
            type: 'object',
            properties: {
              key: {
                type: 'string',
                description: 'Une clé courte et unique dans le brouillon (« a », « api », « 2 »), par laquelle les autres cartes la citent dans `after`. Par défaut, sa position à partir de 1.',
              },
              title: { type: 'string', description: "Titre court, à la manière d'un ticket : ce qu'il faut faire." },
              description: {
                type: 'string',
                description: "Description en markdown, compréhensible sans ce fil : le besoin, ce qui est décidé, les fichiers concernés. `#12` cite une carte.",
              },
              subtasks: { type: 'array', items: { type: 'string' }, description: 'Sous-tâches cochables, une ligne chacune.' },
              after: {
                type: 'array',
                items: { type: 'string' },
                description: 'Clés des cartes du brouillon qui doivent être finies avant celle-ci (liens « bloque »).',
              },
              blocked_by: {
                type: 'array',
                items: { type: 'integer' },
                description: 'Numéros des cartes existantes qui doivent être finies avant celle-ci.',
              },
              related: {
                type: 'array',
                items: { type: 'integer' },
                description: 'Numéros des cartes existantes proches, qui seront liées à celle-ci (« liée à »).',
              },
            },
            required: ['title'],
          },
        },
      },
      required: ['cards'],
    },
  },
  {
    name: 'list_actions',
    description:
      "Liste les actions de ce projet : les boutons de l'onglet Actions du panneau Solera, qui lancent une commande d'un clic (serveur de dev, tests, seed…). Rend pour chacune son identifiant, sa nature, sa commande et si l'utilisateur l'a validée. Appelle-le avant register_action, pour modifier un bouton existant plutôt que d'en créer un doublon.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'register_action',
    description:
      `Crée ou modifie une action du projet : un bouton que l'utilisateur lance d'un clic depuis Solera, dans le worktree de la conversation où il clique. Sert quand l'utilisateur le demande (« ajoute un bouton pour lancer le serveur »), ou de ta propre initiative quand tu mets en place une commande qu'il relancera souvent : serveur de dev, suite de tests, script de debug, seed de base. Pas pour une commande d'un seul usage. Deux natures : \`service\` pour ce qui tourne en continu (porté par une unité systemd solera-app-*, visible dans la page Services, qui survit à cette session) ; \`task\` pour ce qui se termine (joué dans un terminal du panneau, avec son code de sortie). Rien n'est écrit dans le dépôt. Une \`task\` peut aussi être planifiée (\`schedule\`) : elle part seule à sa cadence, sans terminal, à la racine du projet (plus son \`subdir\`), et sa sortie finit dans ses passages ; avec \`on_demand: false\`, elle n'a plus de bouton. Un \`service\` planifié démarre à sa cadence, et s'arrête à \`schedule.stop\` s'il en a un. Un \`service\` tourne là où on le lance, ou ailleurs selon \`placement\`. Une action créée, ou dont tu changes la commande, la nature, le dossier, la cadence, le placement ou l'arrêt, attend que l'utilisateur la valide avant son premier lancement, d'un clic comme à sa cadence. Avec \`id\`, modifie l'action existante (seuls les champs donnés changent).`,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: "Identifiant d'une action existante à modifier (voir list_actions). Omettre pour en créer une." },
        label: { type: 'string', description: `Libellé du bouton, court (${MAX_ACTION_LABEL_CHARS} caractères au plus) : « Serveur de dev », « Tests e2e ».` },
        kind: { type: 'string', enum: ['task', 'service'], description: '`service` pour ce qui tourne en continu, `task` pour ce qui se termine.' },
        command: {
          type: 'string',
          description: `Commande shell (${MAX_ACTION_COMMAND_CHARS} caractères au plus), jouée par \`$SHELL -lc\`. Écris-la pour qu'elle marche depuis n'importe quel worktree du projet : pas de chemin absolu vers ce worktree-ci. Un serveur doit écouter sur 127.0.0.1.`,
        },
        description: { type: 'string', description: 'Une phrase qui dit ce que fait le bouton, montrée sous son libellé.' },
        subdir: { type: 'string', description: 'Sous-dossier relatif où lancer la commande (ex. `apps/web`). Omettre pour la racine du worktree.' },
        url: {
          type: 'string',
          description:
            "Pour un `service` : l'adresse où l'ouvrir, affichée en lien quand il tourne. `{port}` y est remplacé par le port sur lequel il écoute (ex. `http://mon-hote:{port}`). Elle doit être joignable depuis le navigateur de l'utilisateur : pas `localhost` si Solera tourne sur une autre machine que la sienne ; reprends l'adresse que donnent tes consignes s'il y en a une.",
        },
        placement: {
          type: 'string',
          enum: ['follow', 'root', 'branch', 'per-worktree'],
          description:
            "Pour un `service` seulement : où il tourne. `follow` (défaut) : là où on le lance, une seule instance qu'on bascule d'un worktree à l'autre. `root` : toujours à la racine du projet. `branch` : toujours sur la branche `branch`. `per-worktree` : une instance par worktree, chacune sur un port libre reçu dans `PORT` ; son `url` doit alors contenir `{port}`. Une `task` tourne toujours là où on la lance.",
        },
        branch: {
          type: 'string',
          description: 'Avec `placement: "branch"` : la branche sur laquelle le service tourne toujours.',
        },
        schedule: {
          type: 'object',
          description: `La planifier. Exactement une cadence, comme schedule_task : \`every_minutes\` (${MIN_AGENT_SCHEDULE_MINUTES} au moins), \`cron\` (cinq champs, heure du serveur) ou \`at\` (date ISO 8601). En plus, au besoin : \`max_duration_minutes\` (coupée au-delà, ${DEFAULT_SCHEDULE_DURATION_MINUTES} par défaut) et \`enabled\` (false met en pause ; seul, en modification, garde la cadence). Pour un \`service\`, \`stop\` : l'heure où l'arrêter, une cadence de la même forme (\`{ cron: '0 20 * * 1-5' }\`), null pour la retirer ; sans elle, il tourne jusqu'à ce qu'on l'arrête. \`null\` retire la planification.`,
          properties: {
            every_minutes: { type: 'integer' },
            cron: { type: 'string' },
            at: { type: 'string' },
            max_duration_minutes: { type: 'integer' },
            enabled: { type: 'boolean' },
            stop: {
              type: 'object',
              properties: { every_minutes: { type: 'integer' }, cron: { type: 'string' }, at: { type: 'string' } },
            },
          },
        },
        on_demand: {
          type: 'boolean',
          description: "Faux : la commande ne part qu'à sa cadence, sans bouton ni run_action. Vrai par défaut ; une commande non planifiée l'est toujours.",
        },
      },
    },
  },
  {
    name: 'remove_action',
    description: "Supprime une action du projet, et arrête son service s'il tourne. Seulement à la demande de l'utilisateur, ou pour un bouton que tu as créé et qui n'a plus d'objet.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: "Identifiant de l'action (voir list_actions)." } },
      required: ['id'],
    },
  },
  {
    name: 'run_action',
    description:
      "Lance une action du projet dans le worktree de cette conversation, comme le ferait un clic de l'utilisateur. Un `service` démarre son unité systemd : la réponse dit s'il tient, ses ports, et comment lire son journal. Une `task` s'ouvre dans un terminal du panneau, sous les yeux de l'utilisateur, mais tu n'en lis pas la sortie : pour exploiter un résultat, exécute plutôt la commande dans ton shell. Une exécution qui tourne encore dans ce worktree n'est pas doublée. La commande part telle quelle, sans argument ajouté.",
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: "Identifiant de l'action (voir list_actions)." } },
      required: ['id'],
    },
  },
  {
    name: 'start_session',
    description:
      "Lance une nouvelle conversation Solera dans ce projet, que l'utilisateur suit et reprend comme les autres. Sert quand l'utilisateur te demande de confier un travail à une autre session (« lance ça dans une autre session », « lance une session Codex en effort max pour… »), ou de traiter une carte du board à part. Pas pour ce que tu découvres seul sans qu'on te l'ait demandé : crée plutôt une carte avec create_card. Pas non plus pour un travail qui sert ta propre tâche : tes sous-agents sont faits pour ça. La nouvelle session ne connaît rien de ce fil : `prompt` doit se suffire. Elle démarre avec les réglages par défaut du projet pour ce CLI (permissions comprises), modèle et effort en plus si tu les donnes. Rend son identifiant : enchaîne avec notify_when_done si tu dois reprendre quand elle aura fini.",
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: `La mission, en markdown, ${MAX_LAUNCH_PROMPT_CHARS} caractères au plus. Elle doit se comprendre seule : contexte, fichiers en cause, ce qui est attendu, comment vérifier, et ce qu'il ne faut pas toucher. Ne cite pas « ce dont on parlait » : la session n'a pas ce fil.`,
        },
        title: {
          type: 'string',
          description: 'Titre de la conversation dans Solera. Omettre pour le laisser venir de la mission.',
        },
        agent: {
          type: 'string',
          enum: ['claude', 'codex', 'opencode', 'grok'],
          description: 'CLI de la session. Omettre pour le même que le tien.',
        },
        model: {
          type: 'string',
          description:
            "Modèle, par sa valeur ou son nom affiché tel que l'utilisateur le dit (« opus », « Astra »). Omettre pour le défaut du projet. list_models donne ce qui existe.",
        },
        effort: {
          type: 'string',
          description:
            "Niveau d'effort (`low`, `medium`, `high`…, selon le modèle). `max` désigne le niveau de ce nom, ou à défaut le plus haut que le modèle accepte. Omettre pour le défaut du projet.",
        },
        worktree: {
          type: 'string',
          description:
            "Où elle travaille. Omettre pour le même arbre que toi. `@root` pour la racine du projet. Sinon le nom d'un worktree existant, ou d'une branche à créer en worktree depuis HEAD (par exemple `fix/titre-tronque`) : à préférer pour un travail sans rapport avec le tien, pour que vos modifications ne se mêlent pas.",
        },
        card: {
          type: 'integer',
          description: 'Numéro de la carte que la session traite. Elle y est rattachée et passe « en cours » si elle était « à faire ».',
        },
        confined: {
          type: 'boolean',
          description:
            "La confiner : elle n'écrit que dans son arbre, ne voit ni les identifiants de l'hôte ni les autres dépôts, et tourne sans demandes d'autorisation. Elle ne pourra donc ni pousser ni ouvrir de PR. `false` pour l'environnement du projet tel qu'il est réglé. Omettre pour le réglage du projet. Une session confinée ne lance que des sessions confinées.",
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'create_worktree',
    description:
      "Crée un worktree git de ce projet, par Solera, et y rattache ta session : l'utilisateur retrouve l'arbre, son état et ta session dans la vue Chantiers du projet, d'où il le nettoie une fois fusionné. C'est la façon de travailler à l'écart de l'arbre principal : n'utilise pas `git worktree add` toi-même, Solera ne saurait ni que l'arbre existe ni que tu y travailles. Ton répertoire de travail ne change pas : tu travailles dans l'arbre par chemins absolus, que la réponse te donne. Appelle list_worktrees avant, pour reprendre un arbre qui existe plutôt que d'en créer un second. Pour confier un travail à une nouvelle session dans un arbre à part, préfère start_session avec `worktree`.",
    inputSchema: {
      type: 'object',
      properties: {
        branch: {
          type: 'string',
          description:
            "Nom de la branche, qui nomme aussi l'arbre : lettres, chiffres, . _ - /, par exemple `fix/titre-tronque`. Une branche existante est reprise telle quelle ; un worktree Solera du même nom est rendu sans être recréé.",
        },
        base: {
          type: 'string',
          description: "D'où part une branche neuve. Omettre pour la branche par défaut du projet (celle que désigne origin/HEAD, sinon main).",
        },
      },
      required: ['branch'],
    },
  },
  {
    name: 'list_worktrees',
    description:
      "Liste les worktrees de ce projet, y compris ceux créés hors de Solera, avec leur état par rapport à la branche par défaut (non commité, à fusionner, fusionné, sans travail encore, introuvable, illisible) et les sessions qui y travaillent. Sert avant create_worktree, pour reprendre un arbre existant, et pour savoir si un chantier est déjà fusionné.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'schedule_task',
    description:
      "Crée une tâche planifiée dans ce projet : Solera rejouera `prompt` à la cadence donnée, chaque fois dans une session neuve, même quand aucune session n'est ouverte et après un redémarrage. C'est le planificateur durable, commun à tous les CLI ; les boucles propres à une session (`/loop`, `CronCreate`) meurent avec elle. Sert quand l'utilisateur demande un travail récurrent ou différé (« vérifie ça tous les lundis », « relance l'audit demain à 9 h »). Pas de ta propre initiative : une tâche consomme du quota à chaque tir. Les tirs tournent sans personne au clavier, à la racine du projet ou dans un worktree neuf (`worktree_mode`), avec les permissions par défaut du projet pour ce CLI ; ils n'encombrent pas la liste des sessions, l'utilisateur les retrouve sous la tâche et la gère dans la vue Planification. Donne au plus une cadence parmi `every_minutes`, `cron` et `at` ; sans cadence, la tâche ne part qu'à la demande, d'un clic dans l'interface.",
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Nom court de la tâche, tel qu\'il apparaîtra dans la sidebar : « Veille des CLI », « Audit des dépendances ».',
        },
        prompt: {
          type: 'string',
          description: `La consigne rejouée à chaque tir, en markdown, ${MAX_SCHEDULE_PROMPT_CHARS} caractères au plus. Elle doit se comprendre seule, la session ne connaissant rien de ce fil : quoi vérifier, où, quoi faire d'une trouvaille (ouvrir une carte, écrire un rapport), et quoi ne pas toucher. Solera y ajoute la date du tir, la date et le lien du tir précédent et sa dernière réponse ; \`{{date}}\`, \`{{previous_run_date}}\`, \`{{previous_run_url}}\` et \`{{previous_run_summary}}\` les placent où tu veux.`,
        },
        every_minutes: {
          type: 'integer',
          description: `Intervalle entre deux tirs, en minutes, ${MIN_AGENT_SCHEDULE_MINUTES} au moins. Le premier tir part un intervalle après la création.`,
        },
        cron: {
          type: 'string',
          description:
            "Motif cron à cinq champs (minute heure jour mois jour-de-semaine), lu à l'heure du serveur : `0 9 * * 1` pour chaque lundi à 9 h.",
        },
        at: {
          type: 'string',
          description: 'Date et heure d\'un tir unique, ISO 8601 avec fuseau : `2026-10-12T09:00:00+02:00`.',
        },
        on_demand: {
          type: 'boolean',
          description: "La tâche se lance aussi d'un clic, en plus de sa cadence. Vrai par défaut ; `false` exige une cadence.",
        },
        worktree_mode: {
          type: 'string',
          enum: ['root', 'new'],
          description:
            "Où s'ouvre chaque tir : `root` à la racine du projet (défaut), `new` dans un worktree neuf, sur une branche nommée d'après la tâche et l'heure, partie de la branche par défaut. `new` pour un tir qui modifie du code : il ne touche pas l'arbre où l'on travaille.",
        },
        agent: {
          type: 'string',
          enum: ['claude', 'codex', 'opencode', 'grok'],
          description: 'CLI des tirs. Omettre pour le même que le tien.',
        },
        model: {
          type: 'string',
          description: 'Modèle, par sa valeur ou son nom affiché. Omettre pour le défaut du projet. list_models donne ce qui existe.',
        },
        effort: {
          type: 'string',
          description: "Niveau d'effort, comme pour start_session. Omettre pour le défaut du projet.",
        },
        max_duration_minutes: {
          type: 'integer',
          description: `Durée au-delà de laquelle un tir est interrompu. ${DEFAULT_SCHEDULE_DURATION_MINUTES} par défaut.`,
        },
        overlap: {
          type: 'string',
          enum: ['skip', 'wait'],
          description:
            'Quand un tir arrive alors que le précédent tourne encore : `skip` le saute (défaut), `wait` le fait partir dès que le précédent a fini.',
        },
        check_script: {
          type: 'string',
          description: `Script de vérification joué par Solera avant chaque tour, pour ne réveiller le LLM que quand il y a quelque chose à faire (une version publiée, un fichier changé, un test qui casse). Shell par défaut, ou tout langage avec un shebang ; ${MAX_CHECK_SCRIPT_CHARS} caractères au plus. Il tourne à la racine du projet. Code de sortie : 0 lance le tour, ${CHECK_SKIP_EXIT_CODE} l'écarte sans session (la première ligne de sa sortie sert de raison), tout autre code est une erreur et rien n'est lancé. Sa sortie standard est transmise au tour (\`{{check_output}}\` la place dans le prompt). Variables : SOLERA_STATE_DIR (dossier conservé d'un tir à l'autre, pour comparer avec la dernière fois), SOLERA_FIRED_AT, SOLERA_TRIGGER, SOLERA_PREVIOUS_RUN_AT, SOLERA_PROJECT_DIR. Le script ne tournera qu'une fois validé par l'utilisateur : dis-le-lui.`,
        },
        check_timeout_seconds: {
          type: 'integer',
          description: `Délai du script de vérification, en secondes. ${DEFAULT_CHECK_TIMEOUT_SECONDS} par défaut.`,
        },
      },
      required: ['name', 'prompt'],
    },
  },
  {
    name: 'list_models',
    description:
      "Liste les modèles que chaque CLI propose, avec leurs niveaux d'effort, et les réglages par défaut d'une session lancée dans ce projet. Appelle cet outil quand l'utilisateur nomme un modèle pour start_session et que tu n'es pas sûr de sa valeur.",
    inputSchema: {
      type: 'object',
      properties: {
        agent: {
          type: 'string',
          enum: ['claude', 'codex', 'opencode', 'grok'],
          description: 'Ne rendre que ce CLI. Omettre pour tous.',
        },
      },
    },
  },
  {
    name: 'rename_session',
    description:
      "Donne un titre court et parlant à ta propre session, celui qui la fait retrouver dans la sidebar de Solera. Fais-le dès que tu as compris la demande, sans demander de confirmation : 3 à 6 mots dans la langue de l'utilisateur, qui nomment le sujet concret (« Refonte de la sidebar », « Corriger la connexion ») plutôt que de recopier sa phrase ou d'annoncer où en est le travail. Ne le change ensuite que si le sujet principal change. Un titre choisi par l'utilisateur l'emporte : si Solera le conserve, ne réessaie pas. Cet outil ne renomme aucune autre session.",
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SESSION_TITLE_CHARS,
          description: `Le titre, sur une ligne, ${MAX_SESSION_TITLE_CHARS} caractères au plus.`,
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'set_project_image',
    description:
      "Pose ou remplace l'image de ce projet dans Solera, celle qui le fait reconnaître d'un coup d'œil dans la navigation. Elle s'affiche en tout petit, dans un carré : préfère une icône ou un logo sans texte à une bannière. Sources, dans l'ordre : un logo ou une icône déjà dans le dépôt ; à défaut un SVG simple que tu dessines pour évoquer le projet, ou une image générée si tu as un outil pour ça, et dans ces deux cas passe `provisional: true`. Appelle aussi cet outil quand le projet gagne un vrai logo ou en change, pour que l'image suive.",
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            "Chemin absolu du fichier image : PNG, JPEG, GIF, WebP ou SVG, carré de préférence, 1 Mo au plus. Le fichier est copié, il peut être supprimé ensuite.",
        },
        provisional: {
          type: 'boolean',
          description:
            "Vrai quand l'image est une solution d'attente, dessinée ou générée faute de logo dans le projet : les sessions suivantes se verront rappeler de la remplacer dès qu'un vrai logo existe. Faux, par défaut, quand c'est le logo du projet.",
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'share_artifact',
    description:
      "Livre un fichier à l'utilisateur : il le voit dans le fil de cette conversation (image, PDF) ou le télécharge, sur ordinateur comme sur téléphone. Réserve-le aux livrables destinés à l'utilisateur — un PDF, un export, une image, un rapport — et ne partage jamais le code que tu as modifié : il se lit dans le dépôt et dans les diffs. Le fichier est copié au moment de l'appel, tel qu'il est : repartage-le après l'avoir modifié. Un seul fichier par appel ; pour en livrer plusieurs, fais-en une archive zip.",
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: `Chemin absolu du fichier à livrer, ${MAX_ARTIFACT_BYTES / 1024 / 1024} Mo au plus.`,
        },
        caption: {
          type: 'string',
          maxLength: 500,
          description: "Une phrase qui dit à l'utilisateur ce qu'est ce fichier. Facultatif.",
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'send_session_message',
    description:
      "Envoie un message à une autre conversation de ce projet, identifiée par le `id` rendu par list_sessions ou find_file_edits. Solera le lui remet dans quelques secondes : injecté dans son tour si elle travaille, sinon en la relançant pour qu'elle le lise. Sa réponse, si elle en fait une, te parvient de la même façon. Sert quand la coordination ne peut pas attendre l'utilisateur : prévenir qu'on va toucher à un fichier qu'elle modifie, lui demander de libérer l'arbre ou une branche, lui signaler qu'un travail dont elle dépend est fini, lui poser une question sur un choix qu'elle a fait. Pas pour bavarder ni pour rendre compte : chaque message coûte un tour à son destinataire. Si tu attends une réponse pour continuer, termine ton tour après l'envoi plutôt que d'attendre en boucle ; la réponse te relancera.",
    inputSchema: {
      type: 'object',
      properties: {
        to: {
          type: 'string',
          description: 'Identifiant de la conversation destinataire, tel que rendu par list_sessions.',
        },
        body: {
          type: 'string',
          description: `Texte du message, en markdown, ${MAX_PEER_MESSAGE_CHARS} caractères au plus. Il doit se comprendre seul : le destinataire ne connaît ni ton fil ni ce que l'utilisateur t'a demandé.`,
        },
        reply_to: {
          type: 'string',
          description:
            "Identifiant du message auquel tu réponds, quand c'en est une. Il figure dans le message reçu. Permet à Solera de borner un échange qui tournerait en rond.",
        },
      },
      required: ['to', 'body'],
    },
  },
  {
    name: 'broadcast_session_message',
    description:
      "Annonce un message à toutes les autres conversations de ce projet qui travaillent en ce moment, et à elles seules : celles au repos ne sont pas relancées. Sert aux gestes qui touchent tout le monde : redémarrer le service Solera ou un serveur de dev partagé, changer de branche ou faire un rebase sur l'arbre commun, régénérer des fichiers que d'autres lisent. Les destinataires n'y répondent pas. Pour une question à une session précise, utiliser send_session_message.",
    inputSchema: {
      type: 'object',
      properties: {
        body: {
          type: 'string',
          description: `Texte de l'annonce, ${MAX_PEER_MESSAGE_CHARS} caractères au plus : ce que tu vas faire, quand, et ce que les autres doivent éviter d'ici là.`,
        },
      },
      required: ['body'],
    },
  },
  {
    name: 'notify_when_done',
    description:
      "Demande à être prévenu quand une autre conversation de ce projet aura fini de travailler : plus de tour en cours, ni de travail de fond, ni de boucle. Solera te relance alors avec son état et son dernier message. Sert quand tu dépends de son travail, ou qu'elle occupe un fichier ou l'arbre dont tu as besoin : appelle cet outil puis termine ton tour, au lieu de rappeler list_sessions en boucle. La surveillance expire au bout de 24 heures.",
    inputSchema: {
      type: 'object',
      properties: {
        session: {
          type: 'string',
          description: 'Identifiant de la conversation à surveiller, tel que rendu par list_sessions.',
        },
      },
      required: ['session'],
    },
  },
  {
    name: 'read_session_messages',
    description:
      "Relit les messages échangés entre cette conversation et les autres sessions du projet, reçus comme envoyés, avec leur état de remise. Les messages reçus arrivent d'eux-mêmes dans le fil : cet outil sert à les retrouver après une compaction, à voir si un message envoyé a été remis, ou à lire un message que Solera a retenu sans réveiller la session.",
    inputSchema: {
      type: 'object',
      properties: {
        with: {
          type: 'string',
          description: "Ne rendre que l'échange avec cette conversation. Omettre pour tous.",
        },
      },
    },
  },
  {
    name: 'read_instructions',
    description:
      "Lit SOLERA.md, les consignes que Solera injecte dans le prompt de chaque session, quel que soit son CLI : la partie de ce projet ou la partie globale. Ce que ton prompt en contient date du démarrage de la session ; lis la version courante avant de la modifier.",
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          enum: ['project', 'global'],
          description:
            "`project` (par défaut) pour la partie de ce projet, `global` pour celle qui vaut dans tous les projets. Écrire dans la portée globale est réservé aux comptes administrateurs.",
        },
      },
    },
  },
  {
    name: 'edit_instructions',
    description:
      "Modifie SOLERA.md comme l'outil d'édition de fichiers : remplace un passage exact par un autre. `old_text` doit apparaître une seule fois, sauf avec `replace_all`. Lis d'abord avec read_instructions. Sert à ajouter, corriger ou retirer une consigne quand l'utilisateur le demande, ou à retenir une consigne durable qu'il te donne (« retiens que… », « à partir de maintenant… ») ; pas pour ce qui ne vaut que pour la tâche en cours. Prend effet aux sessions qui démarrent ensuite.",
    inputSchema: {
      type: 'object',
      properties: {
        old_text: {
          type: 'string',
          description: "Passage à remplacer, au caractère près, retours à la ligne compris. Vide pour ajouter `new_text` à la fin.",
        },
        new_text: { type: 'string', description: 'Texte de remplacement, vide pour supprimer le passage.' },
        replace_all: { type: 'boolean', description: 'Remplacer toutes les occurrences. Faux par défaut.' },
        scope: {
          type: 'string',
          enum: ['project', 'global'],
          description:
            "`project` (par défaut) pour la partie de ce projet, `global` pour celle qui vaut dans tous les projets. Écrire dans la portée globale est réservé aux comptes administrateurs.",
        },
      },
      required: ['old_text', 'new_text'],
    },
  },
  {
    name: 'write_instructions',
    description:
      "Réécrit entièrement une partie de SOLERA.md, comme on réécrit un fichier : le contenu donné remplace tout l'existant. Pour une retouche, préfère edit_instructions. Lis d'abord avec read_instructions, pour ne pas effacer ce qui y était.",
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Le nouveau contenu entier, en markdown. Vide pour tout effacer.' },
        scope: {
          type: 'string',
          enum: ['project', 'global'],
          description:
            "`project` (par défaut) pour la partie de ce projet, `global` pour celle qui vaut dans tous les projets. Écrire dans la portée globale est réservé aux comptes administrateurs.",
        },
      },
      required: ['content'],
    },
  },
  {
    name: 'read_memory',
    description:
      "Lit la mémoire de ce projet, les notes que les sessions précédentes, quel que soit leur CLI, ont prises : sans `file`, l'index `MEMORY.md` et la liste des notes ; avec `file`, la note entière. Une note peut avoir vieilli : vérifie-la avant de t'appuyer dessus.",
    inputSchema: { type: 'object', properties: { file: { type: 'string', description: 'Note à lire. Omettre pour l\'index.' } } },
  },
  {
    name: 'write_memory',
    description:
      "Écrit une note dans la mémoire de ce projet, comme on écrit un fichier : le contenu remplace la note s'il y en a une. Sert à retenir ce qui servira aux sessions suivantes et que le dépôt ne dit pas : une préférence de l'utilisateur, une décision et sa raison, un piège rencontré, une ressource externe. Une note commence par un en-tête `---` avec `name`, `description` (une ligne, sert à juger de sa pertinence) et `type` (`user`, `feedback`, `project` ou `reference`), puis le fait. L'index `MEMORY.md` gagne seul une ligne pour une note nouvelle ; il s'écrit aussi directement. Mets à jour une note existante plutôt que d'en créer une seconde sur le même sujet. Une règle que l'utilisateur fixe pour tous ses agents va plutôt dans SOLERA.md.",
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: "Nom du fichier, à plat et en `.md` : `MEMORY.md` pour l'index, sinon un nom court en kebab-case (`port-du-serveur-de-dev.md`).",
        },
        content: { type: 'string', description: 'Contenu entier de la note, en markdown.' },
      },
      required: ['file', 'content'],
    },
  },
  {
    name: 'delete_memory',
    description:
      "Retire une note de la mémoire de ce projet, et sa ligne de l'index. Pour une note devenue fausse ou sans objet.",
    inputSchema: { type: 'object', properties: { file: {
          type: 'string',
          description: "Nom du fichier, à plat et en `.md` : `MEMORY.md` pour l'index, sinon un nom court en kebab-case (`port-du-serveur-de-dev.md`).",
        }, }, required: ['file'] },
  },
  {
    name: 'create_project',
    description:
      "Déclare un nouveau projet Solera sur un dossier du disque. Sert quand l'utilisateur veut qu'un travail vive dans son propre projet, ou quand ce fil n'appartient à aucun projet et qu'il faut lui en donner un. **Crée le dossier toi-même avant d'appeler** (mkdir avec tes outils) : Solera pointe sur un dossier, elle ne le possède pas et ne le crée pas. Le dossier doit être sous celui où cette instance range ses projets. Le projet est privé et vide ; enchaîne avec move_conversation pour y ranger une conversation. Un seul projet par heure et par session.",
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            "Chemin absolu du dossier du projet, déjà créé. Un dépôt git cloné ou un dossier neuf font l'affaire ; un AGENTS.md déjà présent met le projet en mode « consignes du dépôt ».",
        },
        name: {
          type: 'string',
          description: 'Nom du projet dans Solera. Omettre pour le nom du dossier.',
        },
      },
      required: ['path'],
    },
  },
  {
    name: 'move_conversation',
    description:
      "Demande à ranger une conversation dans un projet. **Ne déplace rien** : dépose une demande qui apparaît dans le fil concerné et attend un clic de son propriétaire — c'est lui qui décide d'un rangement, jamais toi. Sert quand une conversation sans projet relève clairement d'un projet (le tien, ou un que tu viens de déclarer avec create_project), ou quand elle travaille visiblement dans le mauvais. Un seul identifiant par appel, et une seule demande en attente à la fois. Le déplacement détache le worktree et la carte, et fait perdre la reprise de la session native du CLI ; le travail non commité, lui, reste dans le projet de départ. La demande affiche ce prix, l'utilisateur tranche ; son issue t'arrive en message à ton prochain tour, sans te relancer.",
    inputSchema: {
      type: 'object',
      properties: {
        conversation: {
          type: 'string',
          description:
            "Identifiant de la conversation à ranger, tel que rendu par list_sessions ou search_history. Omettre pour celle-ci.",
        },
        project: {
          type: 'string',
          description:
            "Identifiant du projet de destination, tel que rendu par create_project. Omettre pour le projet de cette session, s'il en a un.",
        },
      },
    },
  },
  {
    name: 'request_card_change',
    description:
      "Propose de changer une ou plusieurs cartes du board : leur colonne, leur parente, leur échéance, leurs liens « bloque », ou de leur ajouter des sous-tâches. **Ne change rien** : dépose une demande qui apparaît dans cette conversation et attend un clic du propriétaire du projet — c'est lui qui range son board, jamais toi. Sert pour ce que tu ne fais pas seul : passer une carte en terminé ou abandonné (une PR fusionnée et publiée, un chantier qu'une décision a rendu sans objet), toucher à la carte d'une autre session, ou changer l'échéance, la parente ou les blocages d'une carte qui existe déjà. Toutes les colonnes sont permises. Quand le travail d'une carte est fini et opérationnel — sa PR fusionnée et le résultat vérifié —, propose de la **clore** avec `close: true` : le clic la range en terminé, archive toutes ses conversations, la tienne comprise, retire ses worktrees et supprime ses branches fusionnées, sans rien forcer là où du travail n'est pas poussé. Dis dans la raison ce que tu as vérifié. Une carte dont la PR n'est pas fusionnée est refusée. Une carte parente se clôt une fois sa PR vers la branche par défaut fusionnée ; si des enfants restent ouvertes, la clôture les abandonne et la demande les nomme : ne le propose que si l'on t'a dit qu'elles ne se feront pas. Une raison écrite est obligatoire par carte. Une seule demande en attente à la fois, et un seul clic accorde la liste entière : groupe ce qui se décide ensemble plutôt que de déposer carte par carte. L'issue t'arrive en message à ton prochain tour, sans te relancer.",
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'array',
          description: `Les changements proposés, de 1 à ${MAX_CARD_CHANGES} cartes. Chacun porte au moins un de column, close, parent, due, blocks, unblocks, add_subtasks.`,
          items: {
            type: 'object',
            properties: {
              card: {
                type: 'integer',
                description: "Numéro de la carte, tel qu'il s'écrit après le `#`.",
              },
              column: {
                type: 'string',
                enum: ['todo', 'in_progress', 'review', 'done', 'abandoned'],
                description: 'Colonne visée. Avec `close`, done (par défaut) ou abandoned.',
              },
              close: {
                type: 'boolean',
                description:
                  'Clore la carte : la ranger en terminé si elle n\'y est pas, archiver toutes ses conversations, retirer ses worktrees et supprimer ses branches dont la PR est fusionnée.',
              },
              parent: {
                type: 'integer',
                description: 'Numéro de la nouvelle parente, ou 0 pour la détacher de la sienne.',
              },
              due: {
                type: 'string',
                description: "Nouvelle échéance au format AAAA-MM-JJ, ou une chaîne vide pour l'enlever.",
              },
              blocks: {
                type: 'array',
                items: { type: 'integer' },
                description: 'Cartes que celle-ci devra bloquer.',
              },
              unblocks: {
                type: 'array',
                items: { type: 'integer' },
                description: "Cartes qu'elle cessera de bloquer.",
              },
              add_subtasks: {
                type: 'array',
                items: { type: 'string' },
                description: `Sous-tâches à ajouter à la carte, une ligne chacune, ${MAX_SUBTASKS} au plus et 300 caractères chacune. Ajoutées sous ses sous-tâches existantes ; une qu'elle porte déjà est refusée.`,
              },
              reason: {
                type: 'string',
                description:
                  "Pourquoi, en une phrase : ce que tu as constaté qui justifie le changement, pas ce que tu en conclus. C'est elle que l'utilisateur lit avant de cliquer, et une demande sans raison écrite est refusée.",
              },
            },
            required: ['card', 'reason'],
          },
        },
      },
      required: ['changes'],
    },
  },
  {
    name: 'request_decision',
    description:
      "Demande à l'utilisateur de trancher un choix, **sans attendre sa réponse** : la demande ne bloque pas, et la réponse t'arrivera plus tard en message dans cette conversation, ce qui te relancera si tu as fini ton tour. Sers-t'en quand tes instructions prévoient de demander, ou qu'un choix sort de ce qu'elles couvrent et engage quelque chose qu'on ne défait pas facilement ; pour le reste, décide seul : une session qui demande tout ne sert plus à rien. La demande apparaît dans « À décider » et notifie l'utilisateur. Ensuite, termine ton tour ou continue ce qui n'en dépend pas. Une seule demande en attente à la fois. Sans échéance, elle attend que l'utilisateur tranche ; avec une échéance, ton choix par défaut s'applique à son terme, ou tu apprends que personne n'a répondu.",
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'La question, courte (300 caractères au plus), compréhensible sans le reste.',
        },
        context: {
          type: 'string',
          description:
            "Ce qu'il faut savoir pour trancher, en markdown : ce que tu as trouvé, les liens (PR, issue, fichiers), les conséquences de chaque choix.",
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'De 2 à 6 réponses proposées, courtes. Une réponse libre reste toujours possible.',
        },
        default: {
          type: 'string',
          description: "Le choix appliqué si personne ne répond à temps ; il reprend exactement l'un des `options`. Il pose une échéance, celle de `expires_in_hours` ou à défaut le maximum réglé pour la session.",
        },
        expires_in_hours: {
          type: 'number',
          description:
            "Délai de réponse en heures, ramené au maximum que l'utilisateur a réglé pour cette session. Omis et sans `default`, la décision n'a pas d'échéance : elle attend qu'on la tranche.",
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'request_review',
    description:
      "Signale la PR que tu viens d'ouvrir pour ta carte, et lance sa revue : Solera lit la PR sur GitHub, vérifie qu'elle propose ta branche et qu'elle est poussée jusqu'à ton dernier commit, puis lance une session de revue dans ton arbre. Son verdict t'arrive en message ; s'il demande des corrections, corrige, commite, pousse et rappelle cet outil avec la même PR. Un commit déjà relu ne relance rien, et au-delà de trois tours l'utilisateur tranche. Ne fusionne jamais la PR toi-même.",
    inputSchema: {
      type: 'object',
      properties: {
        pr: {
          type: 'string',
          description: 'Le numéro de la PR, ou son URL, tels que `gh pr create` les rend.',
        },
      },
      required: ['pr'],
    },
  },
  {
    name: 'submit_review',
    description:
      "Rend le verdict de ta revue sur la PR que Solera t'a confiée. `approve` s'il ne reste rien de bloquant : la carte passe « à vérifier » et l'auteure est prévenue. `changes` sinon : ton résumé lui est remis, elle corrige et son nouveau commit te revient en message. Ne sert qu'à une session de revue.",
    inputSchema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['approve', 'changes'], description: 'Le verdict.' },
        summary: {
          type: 'string',
          description:
            "Ce que tu as relu et vérifié, et pour `changes`, ce que l'auteure doit corriger : quoi, où, pourquoi, sans qu'elle ait à relire ta session. 4000 caractères au plus ; le détail va dans tes commentaires sur la PR.",
        },
      },
      required: ['verdict', 'summary'],
    },
  },
  {
    name: 'count_active_sessions',
    description:
      "Compte, sur toute l'instance et non plus sur le seul projet, les conversations en train de travailler. Sert à décider s'il est sûr de redémarrer le service Solera, ce qui tue tous les process CLI en cours, y compris celui de cette conversation. Ne rend que des nombres : ni titres, ni projets, ni contenu.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_components',
    description:
      "Liste le design system lié à ce projet : ses composants, chacun avec la ligne d'import à recopier et une phrase sur son usage, puis ses pages de règles (principes, fondations, gabarits). Appelle cet outil avant de créer ou de styler un composant d'interface : ce que tu t'apprêtes à écrire existe peut-être déjà, ou s'assemble à partir de ce qui existe. Rend un résumé : read_component pour les props et les exemples d'un composant, read_ds_page pour une page.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_component',
    description:
      "Lit la fiche d'un composant du design system lié : sa ligne d'import, ce qu'il est et quand s'en servir, ses props avec leurs types, leurs valeurs par défaut et celles qui sont exigées, et le code de chacune de ses stories, qui montrent ses variantes. Appelle cet outil avant d'utiliser un composant : les exemples disent comment il s'emploie ici, mieux qu'un composant du même nom ailleurs.",
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: "Identifiant rendu par list_components (`primitives-button`), ou nom du composant (`Button`).",
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'read_ds_page',
    description:
      "Lit une page de règles du design system lié, en MDX : ses principes, une fondation (couleur, espacement, typographie...) ou un gabarit d'écran. Appelle cet outil quand tu composes un écran ou que tu hésites sur une valeur : la page dit laquelle choisir et pourquoi, là où une fiche de composant ne dit que ce qu'il accepte.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Identifiant rendu par list_components (`principes--docs`).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'show_prototype',
    description:
      "Affiche un prototype dans la vue Web de l'utilisateur : une story que tu as écrite dans le dossier de prototypes de ce projet, compilée par le Storybook du design system lié. Appelle cet outil après avoir écrit ou modifié le fichier : l'aperçu s'ouvre à côté du fil, puis suit tes modifications de lui-même. Rend l'adresse de l'aperçu et les autres stories du fichier, ou l'erreur de Storybook si le fichier ne se lit pas.",
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'string',
          description: 'Chemin du fichier de stories, absolu ou relatif au dossier de prototypes du projet (`Profil.stories.tsx`).',
        },
        story: {
          type: 'string',
          description: 'Nom de la story à afficher, tel qu\'exporté (`Défaut`). La première du fichier si omis.',
        },
      },
      required: ['file'],
    },
  },
]

/**
 * Les outils qu'un fil libre voit : ceux dont l'objet n'est pas un projet.
 *
 * **Ce n'est pas une famille d'autorisation**, et ça n'a rien à faire dans un écran de
 * réglages : rien ici ne s'accorde ni ne se refuse, la liste dit seulement quels outils
 * ont encore un objet quand il n'y a pas de projet. Elle reste en dur. Les familles,
 * elles, sont les booléens de `packages/protocol/src/agent-config.ts` et s'appliquent
 * par-dessus celle-ci, dans `offered`.
 *
 * `create_project` et `move_conversation` sont ici avant d'exister — ils arrivent avec
 * le rangement par l'agent, et c'est justement un fil libre qui en a besoin. Une liste
 * de noms n'a pas à attendre le code : un nom de trop ne filtre rien.
 *
 * Liste filtrée, et non outils listés qui refusent à l'appel. C'est une divergence
 * assumée du motif de la mémoire plus bas (« La mémoire n'est pas disponible dans cette
 * session. ») : un refus à l'appel se paie une fois, vingt descriptions d'outils
 * inutilisables se paient dans le prompt système de chaque fil libre, pour dix-neuf
 * refus. Et la liste ne peut pas se périmer sous l'agent : ranger un fil redémarre son
 * CLI, qui relit `tools/list` et découvre alors les outils du projet rejoint.
 */
const FREE_THREAD_TOOLS = new Set([
  'rename_session',
  'share_artifact',
  'create_project',
  'move_conversation',
  'read_memory',
  'write_memory',
  'delete_memory',
  'read_instructions',
  'edit_instructions',
  'write_instructions',
])

/**
 * Ce qu'un fil libre lit de ces outils : mêmes outils, autre portée.
 *
 * Sa mémoire est celle de son compte, une seule pour tous ses fils libres, et non celle
 * d'un projet ; de SOLERA.md il ne reçoit et ne touche que la partie globale, `project`
 * ne désignant rien. Une description qui lui parlerait de « ce projet » l'enverrait
 * chercher ce qui n'existe pas, et le paramètre `scope` lui offrirait un choix dont une
 * branche est toujours un refus.
 */
function forFreeThread(tool) {
  if (tool.name.endsWith('_memory')) {
    return { ...tool, description: tool.description.replaceAll('ce projet', 'tes fils libres') }
  }
  if (tool.name.endsWith('_instructions')) {
    const { scope, ...properties } = tool.inputSchema.properties
    return {
      ...tool,
      description: `${tool.description} Cette conversation n'appartenant à aucun projet, seule la partie globale de SOLERA.md lui est accessible.`,
      inputSchema: { ...tool.inputSchema, properties },
    }
  }
  return tool
}

/**
 * Mode global : ce que chaque outil fait du paramètre `project`.
 *
 * `required` pour ce qui vit dans un projet (le board, l'historique, un lancement) ;
 * `optional` pour ce qui a aussi un sens sans lui, et dit lequel en le décrivant ;
 * `none` pour ce qui désigne une session, qui porte déjà son projet. Les outils absents
 * de cette liste ne sont pas proposés : ceux qui supposent une session pour signer ou
 * pour recevoir (messagerie entre sessions, surveillance), ceux qui supposent son
 * répertoire de travail (`find_file_edits`, `create_worktree`, `set_project_image`,
 * dont le chemin est sur la machine de Solera et pas sur celle du client), et les
 * demandes qui attendent le clic d'une personne (rangements, décisions) — en mode
 * global, l'appelant est cette personne. Les outils du design system n'ont rien à
 * montrer sans une vue Web à côté du fil.
 */
const GLOBAL_PROJECT_PARAM = {
  search_history: 'required',
  list_cards: 'required',
  read_card: 'required',
  add_card_note: 'required',
  create_card: 'required',
  start_session: 'required',
  schedule_task: 'required',
  list_models: 'required',
  list_worktrees: 'required',
  list_sessions: 'optional',
  read_memory: 'optional',
  write_memory: 'optional',
  delete_memory: 'optional',
  read_instructions: 'optional',
  edit_instructions: 'optional',
  write_instructions: 'optional',
  read_conversation: 'none',
  send_session_message: 'none',
  interrupt_session: 'none',
  reply_session: 'none',
  count_active_sessions: 'none',
  list_projects: 'none',
}

const PROJECT_PARAM_DESCRIPTION = 'Projet visé : son nom ou son identifiant, tels que list_projects les rend.'

/** Ce que veut dire un `project` omis, pour les outils où il est facultatif. */
const PROJECT_OMITTED = {
  list_sessions: 'Omettre pour tous tes projets.',
  read_memory: 'Omettre pour la mémoire de ton compte, celle que partagent tes fils libres.',
  write_memory: 'Omettre pour la mémoire de ton compte, celle que partagent tes fils libres.',
  delete_memory: 'Omettre pour la mémoire de ton compte, celle que partagent tes fils libres.',
  read_instructions: "Omettre pour la partie globale, celle qui vaut dans tous les projets.",
  edit_instructions: "Omettre pour la partie globale, celle qui vaut dans tous les projets. Écrire dans la partie globale est réservé aux comptes administrateurs.",
  write_instructions: "Omettre pour la partie globale, celle qui vaut dans tous les projets. Écrire dans la partie globale est réservé aux comptes administrateurs.",
}

const SESSION_ID_DESCRIPTION = 'Identifiant de la session, tel que list_sessions, search_history ou start_session le rendent.'

/** Les outils du seul mode global : pas d'équivalent dans une session, qui a les siens. */
const GLOBAL_ONLY_TOOLS = [
  {
    name: 'list_projects',
    description:
      "Liste les projets de cette instance Solera que ton compte voit, avec leur dossier, leurs sessions en train de travailler et leur dernière activité. Les autres outils prennent un paramètre `project` : le nom ou l'identifiant rendus ici. Appelle cet outil en premier quand tu ne sais pas sous quel nom Solera connaît un projet.",
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'interrupt_session',
    description:
      "Arrête le tour en cours d'une de tes sessions, comme le bouton Arrêter de Solera. Elle garde son contexte : send_session_message la fait reprendre. Pour une session qui part dans la mauvaise direction et qu'un message glissé dans son tour ne suffirait pas à ramener.",
    inputSchema: {
      type: 'object',
      properties: { session: { type: 'string', description: SESSION_ID_DESCRIPTION } },
      required: ['session'],
    },
  },
  {
    name: 'reply_session',
    description:
      "Répond à ce qu'une de tes sessions attend, tel que read_conversation le décrit en tête : une permission prend `decision` (allowed ou denied) et `scope` (once ou session) ; une question prend `answers`, un objet { id de question: [réponses] }, ou `status: cancelled` ; un plan prend `decision` (approved ou rejected) et `followUpMode` facultatif ; une saisie prend `action` (accept, decline ou cancel) et `content`. Sans `request_id`, répond à la sollicitation ouverte s'il n'y en a qu'une.",
    inputSchema: {
      type: 'object',
      properties: {
        session: { type: 'string', description: SESSION_ID_DESCRIPTION },
        request_id: { type: 'string', description: 'Identifiant de la sollicitation, que read_conversation donne.' },
        decision: { type: 'string', description: 'Permission : allowed ou denied. Plan : approved ou rejected.' },
        scope: { type: 'string', enum: ['once', 'session'], description: "Permission : portée de l'accord, once par défaut." },
        answers: { type: 'object', description: 'Question : { "<id>": ["réponse"] }, plusieurs réponses si la question le permet.' },
        status: { type: 'string', enum: ['answered', 'cancelled'], description: 'Question : cancelled pour ne pas répondre.' },
        followUpMode: { type: 'string', description: "Plan accepté : l'identifiant d'une suite que read_conversation propose." },
        action: { type: 'string', enum: ['accept', 'decline', 'cancel'], description: 'Saisie : accepter avec `content`, ou refuser.' },
        content: { type: 'object', description: 'Saisie : les valeurs demandées.' },
      },
      required: ['session'],
    },
  },
]

/** Plus long qu'un tour de parole, plus court que le délai d'une requête HTTP du relais. */
const MAX_WAIT_SECONDS = 100

/**
 * Les descriptions que le mode global réécrit, parce qu'elles parlent de « ta »
 * session ou de « cette conversation » et que l'appelant n'en a pas. Les autres ne
 * changent que de « ce projet » à « le projet visé ».
 */
const GLOBAL_DESCRIPTIONS = {
  read_conversation:
    "Lit une conversation Solera, identifiée par le `id` que list_sessions, search_history ou start_session rendent. En tête, son état : statut, outil en cours, et ce qu'elle attend de toi s'il y a une permission, une question, un plan ou une saisie en suspens, avec ce qu'il faut pour y répondre par reply_session. Puis le fil, messages de l'utilisateur et de l'agent sans les appels d'outils ; d'un fil trop long, la demande initiale et la fin. Avec `wait_seconds`, attend d'abord que la session finisse son tour ou s'arrête sur une question : c'est la façon de lire sa réponse après start_session ou send_session_message, sans rappeler l'outil en boucle.",
  send_session_message:
    "Écrit à une de tes sessions, comme si tu le tapais dans Solera : glissé dans son tour si elle travaille et que son CLI le permet, mis en file pour la fin du tour sinon ; une session au repos reprend avec son contexte. Pour une mission neuve, préfère start_session. Enchaîne avec read_conversation et `wait_seconds` pour lire sa réponse.",
  list_sessions:
    "Liste les conversations qui travaillent en ce moment, et celles qui ont travaillé récemment, dans un projet ou dans tous les tiens, avec leur état (une session qui « attend une réponse » attend la tienne : read_conversation dit laquelle), leur worktree et sa branche. Appelle cet outil pour savoir où en est le travail, et avant de lancer une session sur un chantier qu'une autre tient peut-être déjà.",
  add_card_note:
    "Ajoute une note au fil d'une carte, désignée par `card`. Sert à laisser aux sessions qui la traiteront ce qu'elles ne pourront pas redécouvrir seules : une décision, une contrainte, ce qui a déjà été tenté. Les notes s'ajoutent et ne s'effacent pas ; elles ne remplacent pas la description de la carte.",
  start_session:
    "Lance une nouvelle conversation Solera dans un projet, que l'utilisateur suit et reprend comme les autres. La session ne connaît rien de ce qui précède : `prompt` doit se suffire. Elle démarre avec les réglages par défaut du projet pour ce CLI (permissions comprises), modèle et effort en plus si tu les donnes. Rend son identifiant : enchaîne avec read_conversation et `wait_seconds` pour lire sa réponse.",
}

function forGlobal(tool) {
  const mode = GLOBAL_PROJECT_PARAM[tool.name]
  const description = (GLOBAL_DESCRIPTIONS[tool.name] ?? tool.description)
    .replaceAll('de ce projet', 'du projet visé')
    .replaceAll('dans ce projet', 'dans le projet visé')
    .replaceAll('ce projet', 'le projet visé')
  // `scope` des consignes cède la place à `project`, qui dit la même chose ; `reply_to`
  // borne les échanges entre sessions, et l'appelant n'en est pas une.
  const dropped = new Set(tool.name.endsWith('_instructions') ? ['scope'] : tool.name === 'send_session_message' ? ['reply_to'] : [])
  const properties = Object.fromEntries(
    Object.entries(tool.inputSchema.properties ?? {}).filter(([key]) => !dropped.has(key)).map(([key, value]) => {
      // Hors session, « le tien » ne désigne aucun CLI ni aucun arbre.
      if (key === 'agent') return [key, { ...value, description: value.description.replace('Omettre pour le même que le tien.', 'Omettre pour Claude.') }]
      if (key === 'worktree') {
        return [key, { ...value, description: value.description.replace('Omettre pour le même arbre que toi. `@root` pour la racine du projet.', 'Omettre pour la racine du projet.').replace(' : à préférer pour un travail sans rapport avec le tien, pour que vos modifications ne se mêlent pas', '') }]
      }
      if (key === 'id' && tool.name === 'read_conversation') return [key, { ...value, description: SESSION_ID_DESCRIPTION }]
      if (key === 'to') return [key, { ...value, description: SESSION_ID_DESCRIPTION }]
      if (key === 'body' && tool.name === 'send_session_message') {
        return [key, { type: 'string', description: `Le message, en markdown, ${MAX_LAUNCH_PROMPT_CHARS} caractères au plus.` }]
      }
      return [key, value]
    }),
  )
  const extra = {}
  if (mode === 'required') extra.project = { type: 'string', description: PROJECT_PARAM_DESCRIPTION }
  if (mode === 'optional') extra.project = { type: 'string', description: `${PROJECT_PARAM_DESCRIPTION} ${PROJECT_OMITTED[tool.name]}` }
  if (tool.name === 'add_card_note') properties.card = { type: 'integer', description: "Numéro de la carte, tel qu'il s'écrit après le `#`." }
  if (tool.name === 'read_conversation') {
    extra.wait_seconds = {
      type: 'integer',
      description: `Attendre d'abord, au plus ce nombre de secondes (${MAX_WAIT_SECONDS} au plus), que la session finisse son tour ou s'arrête sur une question. Au-delà, l'état est rendu tel quel et la session continue.`,
    }
  }
  const required = [
    ...(mode === 'required' ? ['project'] : []),
    ...(tool.name === 'add_card_note' ? ['card'] : []),
    ...(tool.inputSchema.required ?? []),
  ]
  return {
    ...tool,
    description,
    inputSchema: {
      ...tool.inputSchema,
      properties: { ...extra, ...properties },
      ...(required.length > 0 ? { required } : {}),
    },
  }
}

function globalTools() {
  const [listProjects, ...gestures] = GLOBAL_ONLY_TOOLS
  return [
    listProjects,
    ...ALL_TOOLS.filter((tool) => GLOBAL_PROJECT_PARAM[tool.name]),
    ...gestures,
  ].map((tool) => (tool.name === 'list_projects' ? tool : forGlobal(tool)))
}

const TOOLS = GLOBAL
  ? globalTools()
  : PROJECT_ID
    ? ALL_TOOLS
    : ALL_TOOLS.filter((tool) => FREE_THREAD_TOOLS.has(tool.name)).map(forFreeThread)

/**
 * Traduit une saisie libre en requête FTS5.
 *
 * Chaque terme est cité, ce qui neutralise la syntaxe du moteur : sans ça un `-` ou un
 * `"` au milieu d'une phrase fait échouer la requête entière. Pas de préfixe sur le
 * dernier terme, contrairement à la recherche de l'interface : ici la requête arrive
 * complète, personne n'est en train de la taper.
 *
 * Doit rester d'accord avec `apps/server/src/search/search-messages.ts`.
 */
function toMatchQuery(input) {
  return input
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => `"${term.replaceAll('"', '""')}"`)
    .join(' ')
}

/**
 * Conversations du projet dont un message contient la requête.
 *
 * Une conversation peut avoir plusieurs messages qui répondent ; seul le mieux classé
 * est gardé, l'agent cherchant une conversation à ouvrir et non un message isolé. D'où
 * la marge sur la limite SQL, réduite ensuite au nombre demandé.
 *
 * Lit `search_messages`, l'index plein texte que le serveur maintient à l'écriture
 * (`apps/server/src/search/search-index.ts`). Table dérivée, jamais source : un journal
 * indexé de travers se rattrape par `pnpm search:reindex`.
 */
function searchHistory(query, limit) {
  const match = toMatchQuery(query)
  if (!match) return []

  const rows = db
    .prepare(
      `SELECT m.conversation_id AS id,
              c.title AS title,
              c.agent AS agent,
              m.ts AS ts,
              snippet(search_messages, 0, '', '', '...', 15) AS excerpt
       FROM search_messages AS m
       JOIN conversations AS c ON c.id = m.conversation_id
       WHERE search_messages MATCH ?
         AND c.project_id = ?
         AND c.id != ?
         AND c.archived_at IS NULL
       ORDER BY bm25(search_messages)
       LIMIT ?`,
    )
    .all(match, PROJECT_ID, CURRENT_CONVERSATION, limit * 5)

  const best = new Map()
  for (const row of rows) {
    if (!best.has(row.id)) best.set(row.id, row)
    if (best.size >= limit) break
  }
  return [...best.values()]
}

/**
 * La forme qu'une session a dans un message, `session:<id>`, comme celle que rendent
 * les listes. Doit rester d'accord avec `packages/protocol/src/session-references.ts`.
 */
const sessionReference = (id) => `session:${id}`

/** L'identifiant nu, que l'agent l'ait recopié tel quel ou sous sa forme de référence. */
const sessionId = (value) => value.trim().replace(/^session:/i, '')

/**
 * Messages d'un fil, appels d'outils exclus.
 *
 * L'extraction reprend celle de l'index de recherche : mêmes blocs de texte, même
 * exclusion des messages de sous-agents, qui appartiennent à un panneau latéral et non
 * au fil. Le `project_id` est vérifié ici et pas seulement à la recherche : rien
 * n'empêche l'agent de fabriquer un identifiant.
 */
function readConversation(id) {
  const conversation = db
    .prepare(
      `SELECT id, title, agent, created_at AS createdAt
       FROM conversations
       WHERE id = ? AND project_id IS ?`,
    )
    .get(id, PROJECT_ID)
  if (!conversation) return null

  const messages = db
    .prepare(
      `SELECT event.seq AS seq,
              event.payload ->> '$.role' AS role,
              event.ts AS ts,
              group_concat(block.value ->> '$.text', char(10)) AS text
       FROM events AS event, json_each(event.payload ->> '$.blocks') AS block
       WHERE event.conversation_id = ?
         AND event.type = 'message.completed'
         AND block.value ->> '$.type' = 'text'
         AND coalesce(event.payload ->> '$.parentToolCallId', '') = ''
       GROUP BY event.seq
       ORDER BY event.seq`,
    )
    .all(id)

  return { conversation, messages }
}

/**
 * Une conversation travaille si un tour est en cours, ou si un travail détaché continue
 * après lui.
 *
 * Les deux compteurs sont sur la ligne de conversation et non déduits du journal : le
 * statut retombe à `idle` à la fin du tour, pas à la fin du travail, et le déduire
 * demanderait de replier le journal de chaque ligne énumérée. Ils sont remis à zéro au
 * démarrage du daemon, donc une valeur non nulle décrit bien un process vivant.
 */
const WORKING = `(c.status = 'running' OR c.background_count > 0 OR c.loop_count > 0)`

/**
 * Conversations du projet qui travaillent, plus celles vues récemment.
 *
 * Celles qui travaillent sortent quelle que soit la fenêtre : une session lancée il y a
 * trois heures et toujours en train de tourner est exactement ce qu'on cherche à ne pas
 * manquer. La fenêtre ne gouverne que les autres.
 */
function listSessions(withinMinutes) {
  // En mode global sans `project`, tous les projets du compte, et ses fils libres quand
  // aucune liste blanche ne le borne : c'est la même règle que `loadTaskForToken`.
  const scope = GLOBAL && !PROJECT_ID ? visibleProjects().map((row) => row.id) : [PROJECT_ID]
  const freeThreads = GLOBAL && !PROJECT_ID && ALLOWED_PROJECTS.length === 0
  return db
    .prepare(
      `SELECT c.id AS id,
              c.title AS title,
              c.agent AS agent,
              c.status AS status,
              c.background_count AS background,
              c.loop_count AS loops,
              c.updated_at AS updatedAt,
              w.name AS worktree,
              p.name AS projectName,
              coalesce(w.path, p.workspace_path) AS path
       FROM conversations AS c
       LEFT JOIN projects AS p ON p.id = c.project_id
       LEFT JOIN worktrees AS w ON w.id = c.worktree_id
       WHERE (c.project_id IN (SELECT value FROM json_each(@scope))
              OR (@free = 1 AND c.project_id IS NULL AND c.user_id = @user))
         AND c.id != @me
         AND c.archived_at IS NULL
         AND (${WORKING} OR c.updated_at >= @since)
       ORDER BY c.updated_at DESC
       LIMIT 50`,
    )
    .all({
      scope: JSON.stringify(scope),
      free: freeThreads ? 1 : 0,
      user: USER?.id ?? null,
      me: CURRENT_CONVERSATION,
      since: Date.now() - withinMinutes * 60_000,
    })
}

/**
 * Branche et nombre de fichiers modifiés d'un arbre de travail, ou null si git ne
 * répond pas.
 *
 * Lu sur le disque à l'appel et non tiré du journal : la question est « où en est
 * l'arbre maintenant », et c'est justement quand une session a changé de branche sous
 * une autre que le journal ne le dit pas. Un appel par arbre distinct, pas par session :
 * dix sessions à la racine du projet ne coûtent qu'un `git status`.
 */
function gitState(path, cache) {
  if (cache.has(path)) return cache.get(path)
  let state = null
  try {
    const out = execFileSync('git', ['-C', path, 'status', '--porcelain=v1', '--branch'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const [head = '', ...files] = out.split('\n').filter(Boolean)
    const branch = head.startsWith('## HEAD (no branch)')
      ? 'HEAD détachée'
      : head.replace(/^## (No commits yet on )?/, '').split('...')[0].split(' ')[0]
    state = { branch, dirty: files.length }
  } catch {
    // Pas un dépôt, dossier disparu, git absent : l'information manque, rien de plus.
  }
  cache.set(path, state)
  return state
}

/** Une conversation travaille-t-elle, d'après une ligne qui porte statut et compteurs. */
const isWorking = (row) => row.status === 'running' || row.background > 0 || row.loops > 0

/**
 * Le message serait-il retenu plutôt que de relancer son destinataire au repos.
 *
 * Même règle que le relais, évaluée à l'envoi : l'expéditeur qui attend une réponse
 * doit savoir tout de suite qu'elle ne viendra pas sans une personne.
 */
function predictHold(to, replyTo) {
  let depth = 0
  let parent = replyTo
  const up = db.prepare(`SELECT reply_to AS replyTo FROM session_messages WHERE id = ?`)
  while (parent && depth < MAX_HOPS) {
    depth++
    parent = up.get(parent)?.replyTo ?? null
  }
  if (depth >= MAX_HOPS) return 'loop'

  const row = db
    .prepare(
      `SELECT count(*) AS total FROM session_messages
       WHERE to_conversation_id = ? AND kind = 'message' AND delivered_via = 'wake'
         AND delivered_at > ?`,
    )
    .get(to, Date.now() - 60 * 60 * 1000)
  return row.total >= WAKES_PER_HOUR ? 'rate' : null
}

function broadcast(body) {
  const targets = db
    .prepare(
      `SELECT c.id AS id FROM conversations AS c
       WHERE c.project_id = ? AND c.id != ? AND c.archived_at IS NULL AND ${WORKING}`,
    )
    .all(PROJECT_ID, CURRENT_CONVERSATION)
  if (targets.length === 0) return 0

  const insert = writeDb().prepare(
    `INSERT INTO session_messages
       (id, project_id, from_conversation_id, to_conversation_id, kind, body, created_at)
     VALUES (?, ?, ?, ?, 'broadcast', ?, ?)`,
  )
  const now = Date.now()
  writeDb().transaction(() => {
    for (const target of targets) insert.run(randomUUID(), PROJECT_ID, CURRENT_CONVERSATION, target.id, body, now)
  })()
  return targets.length
}

/** Pose une surveillance, sauf s'il en existe déjà une ouverte sur la même cible. */
function watch(target) {
  const open = db
    .prepare(
      `SELECT 1 AS yes FROM session_watches
       WHERE watcher_conversation_id = ? AND target_conversation_id = ? AND fired_at IS NULL`,
    )
    .get(CURRENT_CONVERSATION, target)
  if (open) return false
  writeDb()
    .prepare(
      `INSERT INTO session_watches (id, project_id, watcher_conversation_id, target_conversation_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), PROJECT_ID, CURRENT_CONVERSATION, target, Date.now())
  return true
}

/**
 * Le worktree de la conversation courante, `undefined` si on ne sait pas qui elle est.
 *
 * Sert à ne comparer que ce qui est comparable : deux conversations dans deux worktrees
 * différents éditent le même chemin relatif sans jamais se marcher dessus, ce sont deux
 * fichiers distincts sur le disque. Ne restent donc que celles qui partagent l'arbre.
 */
function currentWorktree() {
  const row = db
    .prepare(`SELECT worktree_id AS worktreeId FROM conversations WHERE id = ?`)
    .get(CURRENT_CONVERSATION)
  return row ? row.worktreeId : undefined
}

/**
 * Qui d'autre a touché à ce fichier, et où en est cette session.
 *
 * L'activité de la conversation voyage avec la modification plutôt que d'être à
 * rechercher ensuite : la question n'est jamais « qui a édité » seule, elle est « qui a
 * édité, et est-ce que ça bouge encore », dont dépend le fait d'attendre ou de passer.
 *
 * Un chemin donné cherche sans fenêtre de temps : une modification non commitée reste
 * dans l'arbre longtemps après la session qui l'a faite, et la borner ferait répondre
 * « personne » au moment où la question se pose. La fenêtre ne sert qu'à la liste
 * générale, qui n'aurait sinon pas de fin.
 *
 * Balayage de la table d'événements, sans index sur le type : mesuré à 30 ms sur 115 000
 * lignes, pour un outil appelé quand un doute survient et non en boucle. Un index
 * partiel serait la sortie si ça devenait chaud.
 */
/**
 * La modification la plus récente hors fenêtre, pour que la réponse vide dise s'il y a
 * quelque chose à aller chercher.
 *
 * Sans ça, « rien dans les 120 dernières minutes » se lit comme « personne n'y a
 * touché », et l'appelant conclut à tort plutôt que d'élargir. Une requête de plus,
 * seulement quand la réponse est vide.
 */
function oldestOutsideWindow({ path, byName, withinMinutes }) {
  const worktree = currentWorktree()
  const filters = [
    `e.type = 'file.edited'`,
    `c.project_id = ?`,
    `c.id != ?`,
    worktree === undefined ? null : `c.worktree_id IS ?`,
    `e.ts < ?`,
    path === null
      ? null
      : byName
        ? `e.payload ->> '$.path' LIKE '%/' || ?`
        : `e.payload ->> '$.path' = ?`,
  ].filter(Boolean)

  const params = [PROJECT_ID, CURRENT_CONVERSATION]
  if (worktree !== undefined) params.push(worktree)
  params.push(Date.now() - withinMinutes * 60_000)
  if (path !== null) params.push(path)

  const row = db
    .prepare(
      `SELECT max(e.ts) AS ts
       FROM events AS e
       JOIN conversations AS c ON c.id = e.conversation_id
       WHERE ${filters.join(' AND ')}`,
    )
    .get(...params)
  return row?.ts ?? null
}

function findFileEdits({ path, withinMinutes }) {
  const exact = path ? path.replace(/^\.\//, '') : null
  const rows = queryEdits({ path: exact, byName: false, withinMinutes })
  if (rows.length > 0 || !exact) return rows

  // Repli et non cumul : tant qu'un chemin exact répond, un homonyme ailleurs dans
  // l'arbre n'est que du bruit. Il ne sert qu'au cas où l'appelant ne connaît que le
  // nom du fichier, ou l'a écrit depuis un autre répertoire que celui du journal.
  return queryEdits({ path: exact.split('/').pop(), byName: true, withinMinutes })
}

function queryEdits({ path, byName, withinMinutes }) {
  const worktree = currentWorktree()

  const filters = [
    `e.type = 'file.edited'`,
    `c.project_id = ?`,
    `c.id != ?`,
    // `IS` et non `=` : le worktree nul, qui vaut « racine du projet », est le cas le
    // plus courant et une égalité SQL ne le rapproche de rien.
    worktree === undefined ? null : `c.worktree_id IS ?`,
    // La fenêtre vaut aussi pour une recherche par chemin. Le journal garde les
    // éditions indéfiniment, y compris celles commitées depuis longtemps : sans borne,
    // la réponse mêle des modifications qui n'expliquent plus rien de l'état de l'arbre
    // à celles qu'on cherche, et laisse croire qu'une session travaille encore dessus.
    `e.ts >= ?`,
    path === null
      ? null
      : byName
        ? `e.payload ->> '$.path' LIKE '%/' || ?`
        : `e.payload ->> '$.path' = ?`,
  ].filter(Boolean)

  const params = [PROJECT_ID, CURRENT_CONVERSATION]
  if (worktree !== undefined) params.push(worktree)
  params.push(Date.now() - withinMinutes * 60_000)
  if (path !== null) params.push(path)

  return db
    .prepare(
      `SELECT e.conversation_id AS id,
              c.title AS title,
              c.agent AS agent,
              c.status AS status,
              c.background_count AS background,
              c.loop_count AS loops,
              w.name AS worktree,
              e.payload ->> '$.path' AS path,
              e.payload ->> '$.action' AS action,
              max(e.ts) AS ts,
              count(*) AS edits
       FROM events AS e
       JOIN conversations AS c ON c.id = e.conversation_id
       LEFT JOIN worktrees AS w ON w.id = c.worktree_id
       WHERE ${filters.join(' AND ')}
       -- Sur les expressions et non sur les alias : la table worktrees a une colonne
       -- path et la table events une colonne ts, que SQLite préfère aux alias de
       -- sortie. Le regroupement se faisait alors par conversation seulement, avec des
       -- comptes cumulés sur tous les fichiers et un chemin pris au hasard dans le lot.
       GROUP BY e.conversation_id, e.payload ->> '$.path'
       ORDER BY max(e.ts) DESC
       LIMIT ${EDIT_ROW_LIMIT}`,
    )
    .all(...params)
}

/**
 * Décompte sur toute l'instance, pour la seule question qui justifie d'en sortir :
 * peut-on redémarrer le service.
 *
 * Des nombres et rien d'autre. Le besoin est de savoir si on va couper quelqu'un, pas
 * de savoir qui ni sur quoi, et rendre des titres ferait de cet outil une fenêtre sur
 * les projets auxquels la conversation n'a pas affaire.
 */
function countActiveSessions() {
  const row = db
    .prepare(
      `SELECT
         sum(CASE WHEN ${WORKING} THEN 1 ELSE 0 END) AS working,
         sum(CASE WHEN ${WORKING} AND c.project_id = ? THEN 1 ELSE 0 END) AS here,
         sum(CASE WHEN c.status = 'awaiting_input' THEN 1 ELSE 0 END) AS awaiting,
         min(CASE WHEN ${WORKING} THEN c.updated_at END) AS oldest
       FROM conversations AS c
       WHERE c.archived_at IS NULL`,
    )
    .get(PROJECT_ID)

  const self = db
    .prepare(`SELECT 1 AS yes FROM conversations AS c WHERE c.id = ? AND ${WORKING}`)
    .get(CURRENT_CONVERSATION)

  return {
    working: row?.working ?? 0,
    here: row?.here ?? 0,
    awaiting: row?.awaiting ?? 0,
    oldest: row?.oldest ?? null,
    includesSelf: Boolean(self),
  }
}

const asDate = (ts) => new Date(ts).toISOString().slice(0, 10)

/** Ancienneté en clair : un horodatage absolu obligerait le modèle à faire la soustraction. */
function ago(ts) {
  const minutes = Math.max(0, Math.round((Date.now() - ts) / 60_000))
  if (minutes < 1) return "à l'instant"
  if (minutes < 60) return `il y a ${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `il y a ${hours} h` : `il y a ${Math.round(hours / 24)} j`
}

/**
 * Une échéance, écrite en clair et relativement à aujourd'hui.
 *
 * Les deux ensemble : la date seule laisse l'agent compter les jours, et l'écart seul
 * ne se recoupe avec rien de ce qu'il lit par ailleurs.
 */
function dueDate(ts) {
  const date = new Date(ts)
  const iso = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  const days = Math.round((ts - Date.now()) / 86_400_000)
  if (days < 0) return `${iso} (dépassée de ${-days} j)`
  if (days === 0) return `${iso} (aujourd'hui)`
  return `${iso} (dans ${days} j)`
}

const STATUS_LABELS = {
  running: 'en cours',
  idle: 'au repos',
  awaiting_input: 'attend une réponse',
  interrupted: 'interrompue',
  error: 'en erreur',
}

/** Ce que fait une conversation, statut et travail détaché réunis en une clause. */
function describeActivity(row) {
  const parts = [STATUS_LABELS[row.status] ?? row.status]
  if (row.background > 0) parts.push(`${row.background} travail(aux) de fond`)
  if (row.loops > 0) parts.push(`${row.loops} boucle(s)`)
  return parts.join(', ')
}

function renderSessions(rows, withinMinutes) {
  const everywhere = GLOBAL && !PROJECT_ID
  if (rows.length === 0) {
    return everywhere
      ? `Aucune conversation de tes projets n'a travaillé dans les ${withinMinutes} dernières minutes.`
      : `Aucune ${GLOBAL ? '' : 'autre '}conversation de ce projet n'a travaillé dans les ${withinMinutes} dernières minutes.`
  }

  const cache = new Map()
  const lines = rows.map((row) => {
    const where = !row.projectName
      ? 'fil libre'
      : `${everywhere ? `projet ${row.projectName}, ` : ''}${row.worktree ? `worktree ${row.worktree}` : 'racine du projet'}`
    const git = row.path ? gitState(row.path, cache) : null
    const tree = git
      ? `, branche ${git.branch}${git.dirty > 0 ? `, ${git.dirty} fichier(s) modifié(s)` : ''}`
      : ''
    return `- ${row.id} | ${sessionReference(row.id)} | ${row.agent} | ${describeActivity(row)} | ${where}${tree} | ${ago(row.updatedAt)}\n  ${row.title}`
  })
  return `${rows.length} conversation(s), fenêtre de ${withinMinutes} min :\n${lines.join('\n')}`
}

const ACTION_LABELS = { created: 'créé', modified: 'modifié', deleted: 'supprimé' }

/**
 * Une conclusion en tête plutôt qu'une table à interpréter.
 *
 * L'outil est appelé au moment d'un doute, et ce que l'appelant doit décider est
 * d'attendre ou de passer. La réponse le dit donc explicitement quand une des sessions
 * travaille encore, au lieu de laisser déduire d'un statut noyé dans une liste.
 */
function renderFileEdits(rows, { path, withinMinutes, older }) {
  if (rows.length === 0) {
    const scope = path ? `n'a touché à « ${seenPath(path)} »` : `n'a modifié de fichier`
    const head = `Aucune autre session de cet arbre de travail ${scope} dans les ${withinMinutes} dernières minutes.`
    return older === null
      ? `${head} Rien de plus ancien non plus.`
      : `${head} La dernière fois remonte à ${ago(older)} : rappeler avec une fenêtre plus large pour la voir.`
  }

  const busy = rows.filter((row) => row.status === 'running' || row.background > 0 || row.loops > 0)
  const lead = busy.length > 0
    ? `Attention, ${busy.length} de ces sessions travaillent encore : attendre peut valoir mieux qu'annuler leurs modifications.`
    : "Aucune de ces sessions ne travaille plus : leurs modifications sont figées."

  // Deux regroupements pour deux questions. Sur un chemin, le sujet est le fichier et
  // chaque ligne dit une session qui y a touché. Sans chemin, le sujet est la session :
  // regrouper par fichier y répétait son titre et son état à chaque ligne, quinze fois
  // à l'identique sur un cas réel, pour un outil censé économiser du contexte.
  const lines = path ? renderByFile(rows) : renderBySession(rows)
  const capped =
    rows.length >= EDIT_ROW_LIMIT
      ? `\n\n[Liste plafonnée à ${EDIT_ROW_LIMIT} couples session-fichier : il peut en manquer.]`
      : ''

  return `${lead}\n\n${lines.join('\n')}${capped}`
}

function renderByFile(rows) {
  return rows.map((row) => {
    const where = row.worktree ? `worktree ${row.worktree}` : 'racine du projet'
    const times = row.edits > 1 ? ` (${row.edits} fois)` : ''
    return `- ${seenPath(row.path)} | ${ACTION_LABELS[row.action] ?? row.action}${times} | ${ago(row.ts)}\n  par ${row.id} (${row.agent}, ${describeActivity(row)}, ${where})\n  ${row.title}`
  })
}

/** Au-delà, la liste de fichiers d'une seule session noie les autres. */
const FILES_PER_SESSION = 8

function renderBySession(rows) {
  const sessions = new Map()
  for (const row of rows) {
    const found = sessions.get(row.id)
    if (found) found.files.push(row)
    else sessions.set(row.id, { head: row, files: [row] })
  }

  return [...sessions.values()].map(({ head, files }) => {
    const where = head.worktree ? `worktree ${head.worktree}` : 'racine du projet'
    // Par nombre d'éditions et non par date : le fichier le plus remué est celui sur
    // lequel une collision est la plus probable, et c'est ce qu'on cherche à voir en tête.
    const sorted = [...files].sort((a, b) => b.edits - a.edits)
    const shown = sorted
      .slice(0, FILES_PER_SESSION)
      .map((file) => `${seenPath(file.path)}${file.edits > 1 ? ` (${file.edits}×)` : ''}`)
    const rest = sorted.length - shown.length
    const tail = rest > 0 ? `, et ${rest} autre(s)` : ''

    return `- ${head.id} (${head.agent}, ${describeActivity(head)}, ${where}), ${ago(head.ts)}\n  ${head.title}\n  ${files.length} fichier(s) : ${shown.join(', ')}${tail}`
  })
}

/**
 * Le board du projet, une ligne par carte.
 *
 * Le compte de sessions vient d'une sous-requête et non d'une jointure : joindre
 * `conversations` dupliquerait la carte autant de fois qu'elle a de sessions, et le
 * `GROUP BY` qu'il faudrait ensuite masquerait les cartes qui n'en ont aucune.
 */
function listCards(column) {
  return db
    .prepare(
      `SELECT c.number   AS number,
              c.title    AS title,
              c.column   AS column,
              c.description AS description,
              c.updated_at  AS updatedAt,
              c.due_at      AS dueAt,
              c.accepted_at AS acceptedAt,
              c.to_clarify_since AS toClarifySince,
              c.milestone   AS milestone,
              m.number      AS parentNumber,
              m.title       AS parentTitle,
              (SELECT COUNT(*) FROM conversations AS v WHERE v.card_id = c.id) AS sessions,
              (SELECT COUNT(*) FROM cards AS k WHERE k.parent_id = c.id) AS children
       FROM cards AS c
       LEFT JOIN cards AS m ON m.id = c.parent_id
       WHERE c.project_id = ?
         AND (? IS NULL OR c.column = ?)
       ORDER BY CASE c.column
                  WHEN 'todo' THEN 0
                  WHEN 'in_progress' THEN 1
                  WHEN 'review' THEN 2
                  WHEN 'done' THEN 3
                  ELSE 4
                END,
                c.position
       LIMIT ?`,
    )
    .all(PROJECT_ID, column, column, CARD_LIMIT + 1)
}

function listActions() {
  return db
    .prepare(
      `SELECT id, label, description, kind, command, subdir, url,
              approved_at AS approvedAt, on_demand AS onDemand, cadence,
              schedule_enabled AS scheduleEnabled, next_run_at AS nextRunAt,
              stop_cadence AS stopCadence, placement, pinned_branch AS pinnedBranch
       FROM project_actions
       WHERE project_id = ?
       ORDER BY created_at`,
    )
    .all(PROJECT_ID)
}

function renderActions(actions) {
  if (actions.length === 0) {
    return "Aucune action dans ce projet. register_action en crée une : un bouton que l'utilisateur lance d'un clic."
  }
  return actions
    .map((action) => {
      const status = action.approvedAt ? 'validée' : "en attente de validation par l'utilisateur"
      const where = action.subdir ? ` — dans \`${action.subdir}\`` : ''
      const about = action.description ? `\n  ${action.description}` : ''
      const link = action.url ? `\n  ouvre ${action.url}` : ''
      const when = action.cadence ? `\n  ${describeActionSchedule(action)}` : ''
      const placed = action.kind === 'service' && action.placement !== 'follow' ? `\n  ${describeActionPlacement(action)}` : ''
      return `- « ${action.label} » (${action.kind}, ${status}, id \`${action.id}\`)${where}${about}${link}${when}${placed}\n  \`${action.command.replace(/\n/g, ' ⏎ ')}\``
    })
    .join('\n')
}

/** Où tourne un service qui ne suit pas, dit comme `register_action` le règle. */
function describeActionPlacement(action) {
  if (action.placement === 'root') return 'placement `root` : toujours à la racine du projet'
  if (action.placement === 'branch') return `placement \`branch\` : toujours sur \`${action.pinnedBranch}\``
  return 'placement `per-worktree` : une instance par worktree, chacune sur son port'
}

/** Une cadence lue en base, dite comme `schedule_task` la dit ; null si illisible. */
function describeCadenceText(raw) {
  let cadence
  try {
    cadence = JSON.parse(raw)
  } catch {
    return null
  }
  return cadence.kind === 'interval'
    ? `toutes les ${cadence.minutes} minutes`
    : cadence.kind === 'cron'
      ? `motif cron \`${cadence.expression}\``
      : `une seule fois, le ${new Date(cadence.at).toLocaleString('fr-FR')}`
}

/** La cadence d'une commande planifiée, et l'arrêt d'un service planifié. */
function describeActionSchedule(action) {
  const rule = describeCadenceText(action.cadence)
  if (rule === null) return 'planifiée (cadence illisible)'
  const next = action.scheduleEnabled
    ? action.nextRunAt
      ? `, prochain tir ${new Date(action.nextRunAt).toLocaleString('fr-FR')}`
      : ''
    : ', en pause'
  const stop = action.stopCadence ? describeCadenceText(action.stopCadence) : null
  return `planifiée : ${rule}${next}${action.onDemand ? '' : ', sans bouton (à sa cadence seulement)'}${stop ? `, arrêtée ${stop}` : ''}`
}

function readCard(number) {
  const card = db
    .prepare(
      `SELECT c.id, c.number, c.title, c.column, c.description, c.created_at AS createdAt,
              c.due_at AS dueAt, c.accepted_at AS acceptedAt, c.to_clarify_since AS toClarifySince,
              c.milestone AS milestone,
              m.number AS parentNumber, m.title AS parentTitle,
              m.column AS parentColumn, m.due_at AS parentDueAt,
              i.url AS issueUrl, i.state AS issueState
       FROM cards AS c
       LEFT JOIN cards AS m ON m.id = c.parent_id
       LEFT JOIN card_issues AS i ON i.card_id = c.id
       WHERE c.project_id = ? AND c.number = ?`,
    )
    .get(PROJECT_ID, number)
  if (!card) return null

  card.sessions = db
    .prepare(
      `SELECT v.id AS id, v.title AS title, v.agent AS agent, v.status AS status,
              v.background_count AS background, v.loop_count AS loops,
              v.updated_at AS updatedAt, w.name AS worktree
       FROM conversations AS v
       LEFT JOIN worktrees AS w ON w.id = v.worktree_id
       WHERE v.card_id = ?
       ORDER BY v.created_at`,
    )
    .all(card.id)

  card.children = db
    .prepare(
      `SELECT number, title, column FROM cards WHERE parent_id = ? ORDER BY number`,
    )
    .all(card.id)

  card.references = db
    .prepare(
      `SELECT t.number AS number, t.title AS title, t.column AS column
       FROM card_refs AS r JOIN cards AS t ON t.id = r.target_id
       WHERE r.source_id = ? ORDER BY t.number`,
    )
    .all(card.id)

  card.referencedBy = db
    .prepare(
      `SELECT sc.number AS number, sc.title AS title, sc.column AS column
       FROM card_refs AS r JOIN cards AS sc ON sc.id = r.source_id
       WHERE r.target_id = ? ORDER BY sc.number`,
    )
    .all(card.id)

  // Les blocages sont posés à la main et vivent dans leur propre table : `card_refs`
  // reste la citation dérivée du texte, et les deux se lisent sous des noms différents.
  card.blocks = db
    .prepare(
      `SELECT t.number AS number, t.title AS title, t.column AS column
       FROM card_blocks AS b JOIN cards AS t ON t.id = b.target_id
       WHERE b.source_id = ? ORDER BY t.number`,
    )
    .all(card.id)

  card.blockedBy = db
    .prepare(
      `SELECT sc.number AS number, sc.title AS title, sc.column AS column
       FROM card_blocks AS b JOIN cards AS sc ON sc.id = b.source_id
       WHERE b.target_id = ? ORDER BY sc.number`,
    )
    .all(card.id)

  // Les liens informatifs (#109) : « liée à » s'écrit une fois, et se lit des deux bouts.
  card.related = db
    .prepare(
      `SELECT o.number AS number, o.title AS title, o.column AS column
       FROM card_relations AS r
       JOIN cards AS o ON o.id = CASE WHEN r.source_id = ? THEN r.target_id ELSE r.source_id END
       WHERE r.kind = 'related' AND (r.source_id = ? OR r.target_id = ?) ORDER BY o.number`,
    )
    .all(card.id, card.id, card.id)

  card.duplicateOf =
    db
      .prepare(
        `SELECT t.number AS number, t.title AS title, t.column AS column
         FROM card_relations AS r JOIN cards AS t ON t.id = r.target_id
         WHERE r.kind = 'duplicate_of' AND r.source_id = ?`,
      )
      .get(card.id) ?? null

  card.duplicates = db
    .prepare(
      `SELECT sc.number AS number, sc.title AS title, sc.column AS column
       FROM card_relations AS r JOIN cards AS sc ON sc.id = r.source_id
       WHERE r.kind = 'duplicate_of' AND r.target_id = ? ORDER BY sc.number`,
    )
    .all(card.id)

  card.attachments = db.prepare(
    'SELECT filename, mime_type AS mimeType, size_bytes AS sizeBytes, storage_path AS path FROM attachments WHERE card_id = ? ORDER BY created_at'
  ).all(card.id).map((file) => ({ ...file, path: seenPath(file.path) }))
  return card
}

/** La carte que traite la conversation courante, s'il y en a une. */
function currentCard() {
  return (
    db
      .prepare(
        `SELECT c.id AS id, c.number AS number, c.title AS title
         FROM conversations AS v JOIN cards AS c ON c.id = v.card_id
         WHERE v.id = ?`,
      )
      .get(CURRENT_CONVERSATION) ?? null
  )
}

/** Les notes d'une carte, du plus ancien au plus récent, avec leur auteur. */
function cardNotes(cardId) {
  return db
    .prepare(
      `SELECT n.body AS body, n.created_at AS createdAt,
              n.conversation_id AS conversationId,
              v.title AS conversationTitle, v.agent AS agent,
              u.display_name AS userName
       FROM card_notes AS n
       LEFT JOIN conversations AS v ON v.id = n.conversation_id
       LEFT JOIN users AS u ON u.id = n.user_id
       WHERE n.card_id = ?
       ORDER BY n.created_at`,
    )
    .all(cardId)
}

function addCardNote(cardId, body) {
  writeDb()
    .prepare(
      `INSERT INTO card_notes (id, card_id, conversation_id, user_id, body, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(randomUUID(), cardId, CURRENT_CONVERSATION || null, USER?.id ?? null, body, Date.now())
}

function setProjectImage(mimeType, data, provisional) {
  writeDb()
    .prepare(
      `INSERT INTO project_images (project_id, mime_type, data, provisional, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (project_id) DO UPDATE SET
         mime_type = excluded.mime_type, data = excluded.data,
         provisional = excluded.provisional, updated_at = excluded.updated_at`,
    )
    .run(PROJECT_ID, mimeType, data, provisional ? 1 : 0, Date.now())
}

/**
 * Le mode de consignes du projet, ou null s'il n'y a pas de projet à interroger. Doit
 * rester d'accord avec `resolveInstructionsMode` de
 * `apps/server/src/instructions/store.ts` : un projet d'avant le réglage suit son dépôt
 * s'il porte un fichier de consignes.
 *
 * Null et non un mode par défaut : rendre `repo` pour un projet introuvable ferait
 * refuser l'outil en disant « ce projet garde ses consignes dans son dépôt », ce qui
 * enverrait l'agent chercher un `AGENTS.md` dans un projet qui n'existe plus.
 */
function projectInstructionsMode() {
  const project = db
    .prepare('SELECT instructions_mode AS mode, workspace_path AS path FROM projects WHERE id = ?')
    .get(PROJECT_ID)
  if (!project) return null
  if (project.mode) return { mode: project.mode, chosen: true }
  const hasFile = REPO_INSTRUCTION_FILES.some((name) => {
    try {
      return statSync(resolve(project.path, name)).isFile()
    } catch {
      return false
    }
  })
  return { mode: hasFile ? 'repo' : 'solera', chosen: false }
}

/** Le compte qui a ouvert cette conversation est-il administrateur. */
function conversationOwnerIsAdmin() {
  if (!CURRENT_CONVERSATION) return false
  const row = db
    .prepare(
      `SELECT u.is_admin AS admin FROM conversations c JOIN users u ON u.id = c.user_id
       WHERE c.id = ?`,
    )
    .get(CURRENT_CONVERSATION)
  return Boolean(row?.admin)
}

/** La partie de SOLERA.md visée, telle qu'elle est en base. */
function readInstructionsRow(projectId) {
  return db
    .prepare('SELECT content, updated_at AS updatedAt FROM instructions WHERE id = ?')
    .get(projectId ?? 'global')
}

/**
 * Réécrit une partie de SOLERA.md d'après sa version courante, dans une transaction :
 * une édition calculée sur un contenu qu'une autre session vient de changer ne doit pas
 * effacer ce changement. `transform` rend le nouveau contenu, ou une chaîne d'erreur
 * dans `{ error }`.
 */
function saveInstructions(projectId, transform, fixMode) {
  const write = writeDb()
  return write.transaction(() => {
    const id = projectId ?? 'global'
    const current = write.prepare('SELECT content FROM instructions WHERE id = ?').get(id)
    const result = transform(current?.content ?? '')
    if (typeof result !== 'string') return result
    if (result.length > MAX_INSTRUCTIONS_CHARS) {
      return {
        error: `SOLERA.md dépasserait ${MAX_INSTRUCTIONS_CHARS} caractères dans cette portée (${result.length}). Elle entre dans le contexte de chaque session : resserre-la.`,
      }
    }

    write
      .prepare(
        `INSERT INTO instructions
           (id, project_id, content, updated_at, updated_by_user_id, updated_by_conversation_id)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           content = excluded.content, updated_at = excluded.updated_at,
           updated_by_user_id = excluded.updated_by_user_id,
           updated_by_conversation_id = excluded.updated_by_conversation_id`,
      )
      .run(id, projectId, result, Date.now(), USER?.id ?? null, CURRENT_CONVERSATION || null)
    if (fixMode) {
      write
        .prepare(`UPDATE projects SET instructions_mode = 'solera' WHERE id = ? AND instructions_mode IS NULL`)
        .run(PROJECT_ID)
    }
    return { content: result }
  })()
}

/**
 * La portée demandée, ou le refus à rendre tel quel. `writing` parce que lire la partie
 * globale est permis à tous, comme dans l'interface.
 */
function instructionsTarget(args, writing) {
  // Un fil libre n'a que la portée globale, et c'est aussi son défaut : `project` n'y
  // désigne rien, et le paramètre ne lui est même pas proposé.
  const scope = PROJECT_ID === null || args?.scope === 'global' ? 'global' : 'project'
  if (PROJECT_ID === null && args?.scope === 'project') {
    return {
      refusal:
        "Cette conversation n'appartient à aucun projet : il n'y a pas de partie de projet à lire ni à écrire. Ici les outils SOLERA.md ne valent que pour la partie globale (`scope: global`), celle qui entre dans toutes les sessions de l'instance.",
    }
  }
  if (scope === 'global') {
    if (writing && !(USER ? Boolean(USER.admin) : conversationOwnerIsAdmin())) {
      return {
        refusal: USER
          ? "La partie globale de SOLERA.md entre dans toutes les sessions de l'instance : seul un compte administrateur peut y écrire, et celui-ci ne l'est pas. Écris dans la partie d'un projet (paramètre `project`)."
          : "La partie globale de SOLERA.md entre dans toutes les sessions de l'instance : seul un compte administrateur peut y écrire, et cette conversation n'appartient pas à l'un d'eux. Écris dans la partie du projet (`scope: project`), ou propose à l'utilisateur de faire la modification lui-même.",
      }
    }
    return { scope, projectId: null, fixMode: false }
  }

  const project = projectInstructionsMode()
  if (!project) {
    return { refusal: "Ce projet n'existe plus dans Solera : ses consignes n'ont plus de support." }
  }
  const { mode, chosen } = project
  if (mode === 'repo') {
    return {
      refusal: GLOBAL
        ? "Ce projet garde ses consignes dans son dépôt, dans `AGENTS.md` ou `CLAUDE.md` : elles se modifient dans le dépôt, pas par ce serveur. Sans `project`, les outils SOLERA.md servent la partie globale."
        : "Ce projet garde ses consignes dans son dépôt, dans `AGENTS.md` ou `CLAUDE.md` : lis-les et modifie-les avec tes outils de fichiers. Les outils SOLERA.md ne servent pour lui qu'à la partie globale (`scope: global`).",
    }
  }
  return { scope, projectId: PROJECT_ID, fixMode: !chosen }
}

const scopeLabel = (scope) => (scope === 'global' ? 'partie globale' : 'partie de ce projet')

/**
 * De quelle mémoire on parle : un fil libre n'en partage aucune avec un projet, il a
 * celle de son compte, commune à tous ses fils libres.
 */
const memoryLabel = () => (PROJECT_ID ? 'du projet' : GLOBAL ? 'de ton compte' : 'de tes fils libres')

/** Les notes de la mémoire, index d'abord. */
function memoryFiles() {
  let names = []
  try {
    names = readdirSync(MEMORY_DIR)
  } catch {
    return []
  }
  return names
    .filter((name) => MEMORY_FILE_PATTERN.test(name))
    .sort((a, b) => (a === MEMORY_INDEX ? -1 : b === MEMORY_INDEX ? 1 : a.localeCompare(b)))
}

function readMemoryFile(file) {
  try {
    return readFileSync(join(MEMORY_DIR, file), 'utf8')
  } catch {
    return null
  }
}

/** Ce que l'en-tête d'une note dit d'elle, pour sa ligne d'index. */
function frontmatterField(content, field) {
  const head = /^---\n([\s\S]*?)\n---/.exec(content)?.[1] ?? ''
  const line = head.split('\n').find((candidate) => candidate.startsWith(`${field}:`))
  return line ? line.slice(field.length + 1).trim().replace(/^["']|["']$/g, '') : null
}

/**
 * Ajoute à l'index la ligne d'une note qu'il ne cite pas encore. Claude tient son index
 * lui-même ; ici l'outil le fait pour que Codex n'ait pas à y penser, et une note absente
 * de l'index est une note que personne ne lira.
 */
function indexNote(file, content) {
  const index = readMemoryFile(MEMORY_INDEX) ?? ''
  if (index.includes(`](${file})`)) return false
  const name = frontmatterField(content, 'name') ?? file.replace(/\.md$/, '')
  const description = frontmatterField(content, 'description')
  const line = `- [${name}](${file})${description ? ` — ${description}` : ''}`
  writeFileSync(join(MEMORY_DIR, MEMORY_INDEX), index.trimEnd() ? `${index.trimEnd()}\n${line}\n` : `${line}\n`)
  return true
}

/** Une conversation du projet que cette session peut joindre, ou null. */
function peerConversation(id) {
  return (
    db
      .prepare(
        `SELECT c.id AS id, c.title AS title, c.agent AS agent, c.status AS status,
                c.background_count AS background, c.loop_count AS loops,
                c.archived_at AS archivedAt
         FROM conversations AS c
         WHERE c.id = ? AND c.project_id = ?`,
      )
      .get(id, PROJECT_ID) ?? null
  )
}

function sendSessionMessage({ to, body, replyTo }) {
  const id = randomUUID()
  writeDb()
    .prepare(
      `INSERT INTO session_messages
         (id, project_id, from_conversation_id, to_conversation_id, body, reply_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, PROJECT_ID, CURRENT_CONVERSATION, to, body, replyTo, Date.now())
  return id
}

/**
 * L'échange de cette conversation avec les autres, du plus ancien au plus récent.
 *
 * Les messages reçus et pas encore remis sont marqués lus au passage : les avoir sous
 * les yeux ici rend leur injection ultérieure redondante, et elle tomberait en plein
 * travail pour redire ce qui vient d'être lu.
 */
function readSessionMessages(withId) {
  const rows = db
    .prepare(
      `SELECT m.id AS id, m.from_conversation_id AS fromId, m.to_conversation_id AS toId,
              m.body AS body, m.kind AS kind, m.reply_to AS replyTo, m.created_at AS createdAt,
              m.delivered_at AS deliveredAt, m.delivered_via AS via,
              o.title AS otherTitle, o.agent AS otherAgent
       FROM session_messages AS m
       LEFT JOIN conversations AS o
         ON o.id = CASE WHEN m.from_conversation_id = @me THEN m.to_conversation_id
                        ELSE m.from_conversation_id END
       WHERE m.project_id = @project
         AND (m.from_conversation_id = @me OR m.to_conversation_id = @me)
         AND (@with IS NULL OR m.from_conversation_id = @with OR m.to_conversation_id = @with)
       ORDER BY m.created_at DESC
       LIMIT ${PEER_HISTORY_LIMIT}`,
    )
    .all({ me: CURRENT_CONVERSATION, project: PROJECT_ID, with: withId })
    .reverse()

  const unread = rows.filter((row) => row.toId === CURRENT_CONVERSATION && row.deliveredAt === null)
  if (unread.length > 0) {
    const mark = writeDb().prepare(
      `UPDATE session_messages SET delivered_at = ?, delivered_via = 'read'
       WHERE id = ? AND delivered_at IS NULL`,
    )
    const now = Date.now()
    for (const row of unread) mark.run(now, row.id)
  }
  return rows
}

/** La colonne, précisée par l'état qu'une carte peut avoir dans « à faire ». */
function cardState(card) {
  const column = COLUMN_LABELS[card.column] ?? card.column
  if (card.column !== 'todo') return column
  if (card.acceptedAt === null) return `${column}, non acceptée`
  if (card.toClarifySince) return `${column}, à préciser`
  return column
}

/**
 * Ce qu'est une carte drapeautée : un jalon, ou, sans enfant, l'idée d'un jalon, un
 * chantier à affiner avant de le découper en cartes.
 */
function milestoneLabel(hasChildren) {
  return hasChildren ? 'jalon' : 'idée de jalon'
}

function capitalized(text) {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function renderCards(rows, column) {
  const truncated = rows.length > CARD_LIMIT
  const shown = truncated ? rows.slice(0, CARD_LIMIT) : rows

  if (shown.length === 0) {
    return column
      ? `Aucune carte dans la colonne « ${COLUMN_LABELS[column]} » de ce projet.`
      : "Ce projet n'a aucune carte. Le board est vide, ce qui ne veut pas dire qu'il n'y a rien à faire : tout n'y est pas forcément décrit."
  }

  const mine = currentCard()?.number ?? null
  const lines = shown.map((row) => {
    const excerpt = (row.description ?? '').trim().replace(/\s+/g, ' ')
    const summary = excerpt
      ? `\n  ${excerpt.length > CARD_EXCERPT_CHARS ? `${excerpt.slice(0, CARD_EXCERPT_CHARS)}...` : excerpt}`
      : ''
    const sessions = row.sessions > 0 ? `, ${row.sessions} session(s)` : ''
    const self = row.number === mine ? ' <- celle de cette conversation' : ''
    const due = row.dueAt ? `, échéance ${dueDate(row.dueAt)}` : ''
    const parent = row.parentNumber ? `, enfant de #${row.parentNumber} « ${row.parentTitle} »` : ''
    const children = row.children > 0 ? `, ${row.children} enfant(s)` : ''
    const milestone = row.milestone ? `, ${milestoneLabel(row.children > 0)}` : ''
    return `- #${row.number} [${cardState(row)}] ${row.title}${milestone}${due}${parent}${children}${sessions}${self}${summary}`
  })

  const head = `${shown.length} carte(s)${column ? ` en « ${COLUMN_LABELS[column]} »` : ''} :`
  const tail = truncated
    ? `\n\n${rows.length - CARD_LIMIT} carte(s) de plus ne sont pas rendues. Filtrer par colonne pour voir le reste.`
    : ''
  return `${head}\n${lines.join('\n')}${tail}`
}

function renderCard(card) {
  const parts = [
    `#${card.number} [${cardState(card)}] ${card.title}`,
  ]

  // L'échéance, la parente et les enfants avant la description : ce sont des lignes
  // courtes, et elles disent pour quand et dans quel ensemble avant ce qu'il y a à faire.
  const head = []
  if (card.acceptedAt === null) {
    head.push("Carte venue de l'extérieur, pas encore acceptée : elle attend qu'une personne l'accepte, la rattache ou la refuse, et ne lance pas de session.")
  }
  if (card.issueUrl) {
    // Le lien, pour que l'agent aille lire la discussion ou y répondre par le serveur MCP
    // de l'outil : Solera n'en synchronise que l'état (#84).
    head.push(
      `Venue de l'issue ${card.issueUrl} (${card.issueState === 'closed' ? 'fermée' : 'ouverte'}). Solera en suit l'état : terminer ou abandonner la carte ferme l'issue, la rouvrir la rouvre. Pour la discussion, commenter ou étiqueter, passe par le serveur MCP de l'outil s'il t'est branché.`,
    )
  }
  if (card.toClarifySince) {
    head.push(`À préciser depuis ${ago(card.toClarifySince)} : des questions attendent une réponse avant le code.`)
  }
  if (card.milestone) {
    head.push(
      card.children.length > 0
        ? `${capitalized(milestoneLabel(true))} : ses enfants livrent dans sa branche, et sa colonne se déduit de la leur.`
        : `${capitalized(milestoneLabel(false))} : pas encore d'enfant, elle attend d'être affinée et découpée en cartes.`,
    )
  }
  if (card.dueAt) head.push(`Échéance : ${dueDate(card.dueAt)}.`)
  if (card.parentNumber) {
    // Une parente est une carte : son numéro se lit par read_card comme n'importe quelle
    // autre, et sa date est son échéance.
    const when = card.parentDueAt ? `, pour le ${dueDate(card.parentDueAt)}` : ''
    head.push(
      `Parente : #${card.parentNumber} « ${card.parentTitle} » [${COLUMN_LABELS[card.parentColumn] ?? card.parentColumn}]${when}.`,
    )
  }
  if (card.children.length > 0) {
    // La colonne d'une parente suit ses enfants : la dire ici évite qu'un agent tente
    // de la déplacer à la main.
    head.push(
      `Enfants (la colonne de cette carte se déduit de la leur) :\n${card.children
        .map((child) => `- #${child.number} [${COLUMN_LABELS[child.column] ?? child.column}] ${child.title}`)
        .join('\n')}`,
    )
  }
  if (head.length > 0) parts.push(head.join('\n'))

  parts.push(card.description.trim() || '(aucune description)')
  if (card.attachments.length) {
    parts.push('Pièces jointes — fichiers locaux consultables avec tes outils de lecture :\n' +
      card.attachments.map((file) => JSON.stringify(file)).join('\n'))
  }

  if (card.sessions.length > 0) {
    const lines = card.sessions.map((session) => {
      const where = session.worktree ? `worktree ${session.worktree}` : 'racine du projet'
      const self = session.id === CURRENT_CONVERSATION ? ' <- celle-ci' : ''
      return `- ${session.agent} | ${describeActivity(session)} | ${where} | ${ago(session.updatedAt)}${self}\n  ${session.title}`
    })
    parts.push(`${card.sessions.length} session(s) sur cette carte :\n${lines.join('\n')}`)
  } else {
    parts.push("Aucune session n'a encore travaillé sur cette carte.")
  }

  const notes = cardNotes(card.id)
  if (notes.length > 0) {
    const lines = notes.map((note) => {
      const who = note.userName
        ? note.userName
        : note.conversationId === CURRENT_CONVERSATION
          ? 'cette conversation'
          : `session ${note.agent ?? '?'}${note.conversationTitle ? ` « ${note.conversationTitle} »` : ''}`
      return `[${who}, ${ago(note.createdAt)}]\n${note.body}`
    })
    parts.push(`${notes.length} note(s) laissée(s) sur cette carte :\n\n${lines.join('\n\n')}`)
  }

  const link = (rows) =>
    rows.map((row) => `- #${row.number} [${COLUMN_LABELS[row.column] ?? row.column}] ${row.title}`).join('\n')
  if (card.blockedBy.length > 0) {
    parts.push(
      `Bloquée par — à ne pas ouvrir avant que celles-ci avancent :\n${link(card.blockedBy)}`,
    )
  }
  if (card.blocks.length > 0) parts.push(`Bloque :\n${link(card.blocks)}`)
  if (card.duplicateOf) parts.push(`Doublon de :\n${link([card.duplicateOf])}`)
  if (card.duplicates.length > 0) parts.push(`Doublons de celle-ci :\n${link(card.duplicates)}`)
  if (card.related.length > 0) parts.push(`Liée à :\n${link(card.related)}`)
  if (card.references.length > 0) parts.push(`Cette carte cite :\n${link(card.references)}`)
  if (card.referencedBy.length > 0) parts.push(`Citée par :\n${link(card.referencedBy)}`)

  return parts.join('\n\n')
}

const DELIVERY_LABELS = {
  steer: 'remis dans son tour en cours',
  queue: 'remis à la fin de son tour',
  wake: 'remis en la relançant',
  read: 'lu par read_session_messages',
  failed: 'remise échouée',
  discarded: 'écarté par une personne',
  expired: 'expiré sans être remis',
  skipped: "pas remis, elle ne travaillait plus",
}

const KIND_LABELS = { message: '', broadcast: 'annonce ', done: 'fin de travail ' }

function renderPeerMessages(rows) {
  if (rows.length === 0) {
    return "Aucun message échangé avec les autres sessions de ce projet."
  }

  const lines = rows.map((row) => {
    const outgoing = row.fromId === CURRENT_CONVERSATION
    const other = outgoing ? row.toId : row.fromId
    const who = `${other}${row.otherTitle ? ` « ${row.otherTitle} »` : ''}`
    const state = row.deliveredAt === null
      ? outgoing
        ? 'pas encore remis'
        : 'retenu, lu à l\'instant'
      : DELIVERY_LABELS[row.via] ?? row.via
    const reply = row.replyTo ? `, en réponse à ${row.replyTo}` : ''
    const kind = KIND_LABELS[row.kind] ?? ''
    return `[${kind}${outgoing ? 'envoyé à' : 'reçu de'} ${who}, ${ago(row.createdAt)}, ${state}${reply}] id ${row.id}\n${row.body}`
  })
  return lines.join('\n\n')
}

function renderCount(state) {
  if (state.working === 0) {
    const suffix =
      state.awaiting > 0
        ? ` ${state.awaiting} attend(ent) une réponse : un redémarrage expirera ces sollicitations.`
        : ''
    return `Aucune conversation ne travaille sur l'instance.${suffix}`
  }

  const parts = [`${state.working} conversation(s) travaillent sur l'instance`]
  if (state.here > 0) parts.push(`dont ${state.here} dans ce projet`)
  if (state.includesSelf) parts.push('dont celle-ci')
  if (state.oldest !== null) parts.push(`la plus ancienne active depuis ${ago(state.oldest)}`)

  const awaiting =
    state.awaiting > 0
      ? ` ${state.awaiting} autre(s) attend(ent) une réponse : un redémarrage expirera ces sollicitations.`
      : ''
  return `${parts.join(', ')}. Un redémarrage du service les coupe toutes.${awaiting}`
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max)}\n[...]` : text
}

function renderSearch(query, results) {
  if (results.length === 0) {
    return `Aucune conversation de ce projet ne contient « ${query} ».`
  }

  const lines = results.map(
    (row) =>
      `- ${row.id} | ${sessionReference(row.id)} | ${row.agent} | échange du ${asDate(row.ts)} | ${row.title}\n  ${row.excerpt}`,
  )
  return `${results.length} conversation(s) pour « ${query} » :\n${lines.join('\n')}`
}

const block = (role, body) => `## ${role === 'user' ? 'Utilisateur' : 'Agent'}\n${body}`

/**
 * Remplit un budget en partant de la fin, sans casser l'ordre chronologique.
 *
 * Un message seul plus gros que le budget entier est rendu quand même, tronqué : rendre
 * une tranche vide en disant qu'elle ne tient pas laisserait l'appelant sans recours.
 */
function fillFromEnd(messages, budget) {
  const kept = []
  let total = 0

  for (let i = messages.length - 1; i >= 0; i--) {
    const body = clip(messages[i].text ?? '', MAX_MESSAGE_CHARS)
    if (total + body.length > budget && kept.length > 0) break
    total += body.length
    kept.unshift({ ...messages[i], body })
  }
  return kept
}

/**
 * Le fil, ou ce qui en tient dans le budget.
 *
 * Les deux bouts plutôt que le début : la fin porte les conclusions, mais le premier
 * message porte la demande, et des conclusions sans énoncé se lisent de travers. Le
 * milieu est ce qu'on sacrifie, en annonçant combien de messages manquent et par où les
 * reprendre.
 *
 * Le curseur est le numéro de message et non un numéro de page : les messages ont des
 * tailles très inégales, donc une page n'est pas une unité stable, et une conversation
 * reprise plus tard décalerait toute numérotation partant de la fin.
 */
function renderThread(found, before) {
  const { conversation, messages } = found
  // « ouverte le » et non une date nue : search_history date le message qui correspond,
  // celle-ci date la création du fil. Deux dates justes pour un même objet se lisent
  // comme une contradiction tant qu'aucune des deux ne dit ce qu'elle mesure.
  const header = `${conversation.title} | ${sessionReference(conversation.id)} (${conversation.agent}, ouverte le ${asDate(conversation.createdAt)})`
  if (messages.length === 0) return `${header}\n\nAucun message dans ce fil.`

  const scoped = before === null ? messages : messages.filter((message) => message.seq < before)
  if (scoped.length === 0) return `${header}\n\nAucun message avant ${before} dans ce fil.`

  // La demande n'est reprise qu'à la première lecture : en remontant le fil, l'appelant
  // l'a déjà, et la lui resservir mangerait le budget de ce qu'il est venu chercher.
  const head = before === null && scoped[0].role === 'user' ? scoped[0] : null
  const rest = head ? scoped.slice(1) : scoped
  const headBody = head ? clip(head.text ?? '', MAX_MESSAGE_CHARS) : ''
  const tail = fillFromEnd(rest, MAX_THREAD_CHARS - headBody.length)

  const parts = head ? [block(head.role, headBody)] : []

  const elided = rest.length - tail.length
  if (elided > 0) {
    parts.push(
      `[${elided} message(s) élidés. Rappeler read_conversation avec before=${tail[0].seq} pour lire ce qui précède.]`,
    )
  }
  for (const message of tail) parts.push(block(message.role, message.body))

  return `${header}\n\n${parts.join('\n\n')}`
}

/** Les outils que la portée de rangement ouvre, et qui n'existent pas sans elle. */
const FILING_TOOLS = new Set(['create_project', 'move_conversation'])

/** Les outils que la famille « Mémoire » ouvre, et qui n'existent pas sans elle. */
const MEMORY_TOOLS = new Set(['read_memory', 'write_memory', 'delete_memory'])

/** Les outils que la famille « Rangement de carte » ouvre. */
const CARD_FILING_TOOLS = new Set(['request_card_change'])

/** Les outils que la famille « Décisions » ouvre. */
const DECISION_TOOLS = new Set(['request_decision'])

/** Le brouillon de cartes, qui a son propre réglage depuis #120. */
const PROPOSE_CARDS_TOOLS = new Set(['propose_cards'])

/**
 * Les deux bouts de la revue d'une PR (#68) : `request_review` pour la session qui a écrit
 * le code, `submit_review` pour celle que Solera lance pour la relire. Une session est
 * l'une ou l'autre, jamais les deux, et c'est la ligne de la revue qui le dit : elle est
 * écrite avant le premier message de la relectrice, donc avant ce process.
 */
const IS_REVIEWER = (() => {
  if (!CURRENT_CONVERSATION) return false
  try {
    return Boolean(db.prepare('SELECT 1 FROM card_reviews WHERE reviewer_conversation_id = ?').get(CURRENT_CONVERSATION))
  } catch {
    return false
  }
})()

/** Les outils du design system lié, qui n'existent pas dans un projet sans DS. */
const DESIGN_SYSTEM_TOOLS = new Set(['list_components', 'read_component', 'read_ds_page', 'show_prototype'])

/**
 * Ce que cette session voit du catalogue, une fois ses familles d'autorisation
 * appliquées. Le critère d'ouverture d'une famille est en tête de
 * `packages/protocol/src/agent-config.ts`.
 *
 * Retirés du catalogue, et non listés puis refusés à l'appel : annoncer un outil qu'on
 * refusera ensuite fait lire son refus comme un échec du modèle. Le refus à l'appel
 * reste quand même, plus bas — un outil peut être appelé par un client qui a gardé une
 * vieille liste.
 */
const offered = (tool) =>
  (FILING || !FILING_TOOLS.has(tool.name)) &&
  // En mode global, la racine et non le dossier : celui-ci suit le projet du dernier
  // appel, et la liste des outils ne doit pas en dépendre.
  ((GLOBAL ? MEMORY_ROOT : MEMORY_DIR) !== '' || !MEMORY_TOOLS.has(tool.name)) &&
  (CARD_FILING || !CARD_FILING_TOOLS.has(tool.name)) &&
  (DECISIONS || !DECISION_TOOLS.has(tool.name)) &&
  (PROPOSE_CARDS || !PROPOSE_CARDS_TOOLS.has(tool.name)) &&
  (tool.name !== 'request_review' || (Boolean(CURRENT_CONVERSATION) && !IS_REVIEWER)) &&
  (tool.name !== 'submit_review' || IS_REVIEWER) &&
  (DESIGN_SYSTEM_STATE !== '' || !DESIGN_SYSTEM_TOOLS.has(tool.name)) &&
  ((ARTIFACT_URL !== '' && ARTIFACT_TOKEN !== '') || tool.name !== 'share_artifact')

const text = (value) => ({ content: [{ type: 'text', text: value }] })

/**
 * Dépose une demande pour le daemon et attend qu'il y réponde.
 *
 * Le daemon balaie la table toutes les demi-secondes ; ce process relit la ligne
 * jusqu'à la trouver traitée, sur sa connexion en lecture seule.
 */
async function requestDaemon(kind, payload) {
  const id = randomUUID()
  writeDb()
    .prepare(
      `INSERT INTO agent_requests (id, project_id, conversation_id, user_id, kind, payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, PROJECT_ID, CURRENT_CONVERSATION, USER?.id ?? null, kind, JSON.stringify(payload), Date.now())

  const read = db.prepare('SELECT settled_at, result, is_error FROM agent_requests WHERE id = ?')
  const deadline = Date.now() + REQUEST_WAIT_MS[kind]
  while (Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, REQUEST_POLL_MS))
    const row = read.get(id)
    if (row?.settled_at) return { ...text(row.result ?? ''), ...(row.is_error ? { isError: true } : {}) }
  }
  return {
    ...text(
      kind === 'start_session'
        ? "Solera n'a pas encore fini de lancer la session (le CLI met du temps à démarrer, ou le service ne tourne pas). Ne relance pas la demande : vérifie avec list_sessions dans un moment."
        : "Solera n'a pas répondu à temps : le service ne tourne peut-être pas. Réessaie plus tard.",
    ),
    isError: true,
  }
}

/**
 * Un manifeste du design system lié, `components` ou `docs`, lu au Storybook que le
 * daemon tient lancé.
 *
 * Lu à chaque appel et jamais gardé : le serveur de dev le recalcule depuis le code
 * présent, et c'est tout l'intérêt de le lire là plutôt que dans un build. Rend
 * `{ data }`, ou `{ error }` dans une phrase que l'agent peut relayer telle quelle.
 */
async function designSystemManifest(kind) {
  const ready = await designSystemReady()
  if (ready.error) return ready
  const { state } = ready

  let response
  try {
    response = await fetch(`${state.url}/manifests/${kind}.json`, { signal: AbortSignal.timeout(30_000) })
  } catch (err) {
    return { error: `Le Storybook du design system (${state.url}) ne répond pas : ${err.message}` }
  }
  if (response.status === 404) {
    return {
      error: `Le Storybook du design system (${seenPath(state.path)}) ne publie pas de manifeste de ${kind === 'docs' ? 'pages' : 'composants'}. Il faut Storybook 10.3 ou plus et \`features: { componentsManifest: true }\` dans son \`.storybook/main.ts\`.`,
    }
  }
  if (!response.ok) return { error: `Le Storybook du design system a répondu ${response.status}.` }
  return { data: await response.json(), state }
}

/** L'état du Storybook une fois prêt, en attendant qu'il le soit : `{ state }` ou `{ error }`. */
async function designSystemReady() {
  const deadline = Date.now() + DESIGN_SYSTEM_WAIT_MS
  let state = null
  for (;;) {
    try {
      state = JSON.parse(readFileSync(DESIGN_SYSTEM_STATE, 'utf8'))
    } catch {
      state = null
    }
    if (state?.status === 'ready' || state?.status === 'failed') break
    if (Date.now() > deadline) break
    await new Promise((done) => setTimeout(done, 500))
  }

  if (!state) {
    return { error: "Le Storybook du design system n'est pas lancé : Solera le démarre au début de chaque tour. Réessaie au prochain message." }
  }
  if (state.status === 'starting') {
    return { error: `Le Storybook du design system (${seenPath(state.path)}) démarre encore. Réessaie dans un moment.` }
  }
  if (state.status === 'failed') {
    return { error: `Le Storybook du design system (${seenPath(state.path)}) n'a pas pu démarrer. Son journal est ${seenPath(state.log)}.\n\n${state.error ?? ''}` }
  }
  return { state }
}

/**
 * L'index des stories du Storybook, qui porte leurs tags : c'est lui qui dit quelles
 * stories de prototype sont des candidats.
 */
async function storyIndex(state) {
  try {
    const response = await fetch(`${state.url}/index.json`, { signal: AbortSignal.timeout(30_000) })
    return response.ok ? Object.values((await response.json()).entries ?? {}) : []
  } catch {
    return []
  }
}

/**
 * Les prototypes, dans le manifeste et dans l'index : rangés à part du DS.
 *
 * Un Storybook sert tous les projets qui lient son DS, et chacun y a son dossier de
 * prototypes. Ceux des autres projets ne sont pas montrés : un candidat reste au
 * projet qui l'a créé tant qu'il n'est pas entré dans le DS, sinon il deviendrait un
 * second DS, officieux. Ceux de ce projet ne sont montrés que s'ils sont candidats ;
 * un écran prototypé n'est pas une brique à réutiliser.
 */
function prototypeScope(state) {
  const root = state.prototypes ? resolve(state.prototypes) : null
  const own = root && PROJECT_ID ? join(root, PROJECT_ID) : null
  const within = (path, directory) => {
    const absolute = resolve(state.path, path ?? '')
    return absolute === directory || absolute.startsWith(directory + sep)
  }
  return {
    own,
    isPrototype: (path) => root !== null && within(path, root),
    isOwn: (path) => own !== null && within(path, own),
  }
}

/** Les composants du DS, sans les prototypes ; puis les candidats de ce projet. */
async function splitComponents(components) {
  const scope = prototypeScope(components.state)
  const entries = Object.values(components.data.components ?? {})
  const ds = entries.filter((entry) => !scope.isPrototype(entry.path))
  const own = entries.filter((entry) => scope.isOwn(entry.path))
  if (own.length === 0) return { ds, candidates: [] }
  const candidateFiles = new Set(
    (await storyIndex(components.state))
      .filter((story) => story.tags?.includes('candidate') && scope.isOwn(story.importPath))
      .map((story) => resolve(components.state.path, story.importPath)),
  )
  return { ds, candidates: own.filter((entry) => candidateFiles.has(resolve(components.state.path, entry.path))) }
}

const firstLine = (value) => (value ?? '').split('\n').map((line) => line.trim()).find(Boolean) ?? ''

/**
 * La première phrase du premier paragraphe : une description de story est du markdown
 * coupé à la largeur du fichier, et sa première ligne s'arrête au milieu d'un mot.
 */
function firstSentence(value) {
  const paragraph = (value ?? '').trim().split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ')
  const sentence = paragraph.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? paragraph
  return sentence.length > 200 ? `${sentence.slice(0, 199)}…` : sentence
}

/**
 * Le premier paragraphe de texte d'une page MDX, hors imports, balises et titres.
 *
 * Et non le `summary` du manifeste : Storybook le coupe à une largeur fixe, au milieu
 * d'un mot, et y laisse la fin du titre.
 */
function firstProse(content) {
  const paragraphs = (content ?? '').split(/\n\s*\n/).map((paragraph) => paragraph.trim())
  return (
    paragraphs.find(
      (paragraph) =>
        paragraph &&
        !/^(?:import|export)\s/.test(paragraph) &&
        !paragraph.startsWith('<') &&
        !paragraph.startsWith('#') &&
        !paragraph.startsWith('```') &&
        !paragraph.startsWith('|'),
    ) ?? ''
  )
}

/**
 * Les imports qui amènent le composant, tirés de ceux de ses stories.
 *
 * Le manifeste les rend tous, ceux des icônes et des utilitaires des exemples compris,
 * dans l'ordre du fichier : la première ligne n'est donc pas forcément celle du DS, ni
 * même une instruction entière. On garde celles qui nomment le composant ; à défaut,
 * toutes, plutôt que d'en deviner une.
 */
function componentImports(entry) {
  const statements = (entry.import ?? '')
    .split(/;\s*\n|\n(?=import\s)/)
    .map((statement) => statement.replace(/\s+/g, ' ').replace(/,\s*}/, ' }').replace(/;$/, '').trim())
    .filter(Boolean)
  const names = [entry.name, entry.reactDocgen?.exportName]
    .filter(Boolean)
    .flatMap((name) => name.split(','))
    .map((name) => name.trim())
  const naming = statements.filter((statement) =>
    names.some((name) => new RegExp(`[{,\\s]${name.replace(/[^\w$]/g, '')}[\\s,}]`).test(statement)),
  )
  return naming.length > 0 ? naming : statements
}

function renderComponentList(entries, candidates, docs) {
  const usable = entries.filter((entry) => !entry.error)
  const broken = entries.filter((entry) => entry.error)
  const lines = [`Design system : ${usable.length} composant(s).`, '', '## Composants']
  for (const entry of usable) {
    const about = firstSentence(docgenOf(entry)?.description || entry.description)
    lines.push(`- \`${entry.id}\` **${entry.name}**${about ? ` — ${about}` : ''}`)
    for (const statement of componentImports(entry)) lines.push(`  \`${statement}\``)
  }
  if (broken.length > 0) {
    lines.push('', `${broken.length} fichier(s) de stories que Storybook n'a pas su lire, donc absents : ${broken.map((entry) => `\`${entry.id}\` (${firstLine(entry.error?.message ?? entry.error?.name)})`).join(', ')}.`)
  }
  if (candidates.length > 0) {
    lines.push(
      '',
      '## Candidats de ce projet',
      "Créés dans les prototypes de ce projet, faute de brique dans le DS, et pas encore acceptés dedans : à réutiliser dans les prototypes, jamais dans le code du projet.",
    )
    for (const entry of candidates) {
      lines.push(`- \`${entry.id}\` **${entry.name}** — ${entry.path}`)
    }
  }
  const pages = docs.error ? [] : Object.values(docs.data.docs ?? {})
  if (pages.length > 0) {
    // Avec leur première phrase : un titre comme « Couleur » ne dit pas qu'on y trouve le
    // nom du jeton d'une erreur, et l'agent va alors le chercher par `grep` dans le code.
    lines.push(
      '',
      '## Pages',
      ...pages.map((page) => {
        const about = firstSentence(firstProse(page.content))
        return `- \`${page.id}\` **${page.title}**${about ? ` — ${about}` : ''}`
      }),
    )
  }
  return lines.join('\n')
}

/**
 * Ce que l'extracteur de props a tiré du composant, quelle que soit sa forme.
 *
 * Storybook range le résultat sous le nom de l'extracteur choisi par le DS :
 * `reactDocgen` par défaut, `reactDocgenTypescript` si son `main.ts` le demande. Les
 * deux disent la même chose dans des champs voisins, et un DS ne doit pas perdre ses
 * props pour avoir choisi l'autre.
 */
function docgenOf(entry) {
  const docgen = entry.reactDocgen ?? entry.reactDocgenTypescript
  if (!docgen) return null
  return {
    description: docgen.description ?? '',
    file: docgen.definedInFile ?? docgen.filePath ?? null,
    props: Object.entries(docgen.props ?? {}).map(([name, prop]) => {
      const type = prop.tsType ?? prop.type ?? prop.flowType
      return {
        name,
        required: Boolean(prop.required),
        type: type?.raw ?? type?.name ?? '?',
        defaultValue: prop.defaultValue?.value ?? null,
        description: prop.description?.trim() ?? '',
      }
    }),
    composes: docgen.composes ?? [],
    error: docgen.error ? (docgen.error.message ?? String(docgen.error)) : null,
  }
}

/** Ce que les types cités ajoutent au plus à une fiche de composant. */
const MAX_TYPES_CHARS = 4000

/** Des noms que tout agent connaît : les chercher dans le DS ne rapporterait rien. */
const WELL_KNOWN_TYPES = new Set([
  'Array', 'ReadonlyArray', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit',
  'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'Promise', 'Set', 'Map',
  'Date', 'Error', 'Function', 'React', 'ReactNode', 'ReactElement', 'JSX', 'CSSProperties',
  'Ref', 'RefObject', 'ComponentProps', 'ComponentPropsWithoutRef', 'HTMLElement',
  'HTMLInputElement', 'HTMLButtonElement', 'HTMLDivElement', 'Element', 'Event',
  'MouseEvent', 'KeyboardEvent', 'ChangeEvent', 'FocusEvent', 'SetStateAction', 'Dispatch',
])

/** Les noms de type qu'un texte de type cite, hors paramètres génériques d'une lettre. */
function typeNames(type) {
  return [...type.matchAll(/\b[A-Z][A-Za-z0-9_]+\b/g)]
    .map((match) => match[0])
    .filter((name) => !WELL_KNOWN_TYPES.has(name))
}

/**
 * La déclaration d'un type dans un source, avec le JSDoc qui la précède.
 *
 * Une lecture de texte et non de TypeScript : elle suit les accolades d'une
 * `interface` et va jusqu'au `;` ou à la ligne vide d'un `type`. Elle rate les
 * déclarations exotiques, et c'est acceptable : elle ne fait que compléter ce que
 * l'extracteur a laissé sous un nom, l'agent garde le chemin du fichier pour le reste.
 */
function declarationOf(source, name) {
  const match = new RegExp(`(^|\\n)((?:export\\s+)?(?:declare\\s+)?(interface|type)\\s+${name}\\b)`).exec(source)
  if (!match) return null
  let begin = match.index + match[1].length
  const before = source.slice(0, begin)
  // Le dernier commentaire seulement, et collé à la déclaration : un commentaire de tête
  // de fichier séparé par une ligne vide parle du module, pas de ce type.
  const doc = /\/\*\*(?:(?!\*\/)[^])*\*\/[ \t]*\n[ \t]*$/.exec(before)
  if (doc) begin = doc.index

  // Une `interface` s'arrête à l'accolade qui ferme son corps ; un `type`, au `;`, à la
  // ligne vide ou à la déclaration suivante, hors parenthèses et accolades. Les chevrons
  // ne comptent pas : `=>` en ferait un de trop, et un générique ne contient pas de `;`.
  let depth = 0
  let i = match.index + match[1].length + match[2].length
  for (; i < source.length; i++) {
    const char = source[i]
    if (char === '{' || char === '(' || char === '[') depth++
    else if (char === '}' || char === ')' || char === ']') {
      depth--
      if (match[3] === 'interface' && char === '}' && depth === 0) {
        i++
        break
      }
    } else if (
      match[3] === 'type' &&
      depth === 0 &&
      (char === ';' || source.startsWith('\n\n', i) || /^\n(?:export|import|const|function|interface|type)\b/.test(source.slice(i, i + 12)))
    ) {
      break
    }
  }
  const declaration = source.slice(begin, i).trim()
  return declaration.length > 1500 ? `${declaration.slice(0, 1500)}\n[...]` : declaration
}

/**
 * Les types que les props nomment sans les détailler, retrouvés dans le source.
 *
 * L'extracteur rend `options: Choice<T>[]` et s'arrête là : sans la forme de `Choice`,
 * l'agent va lire le fichier, ou devine. On cherche dans le fichier du composant, puis
 * dans les fichiers relatifs dont il importe ces noms, et on suit les types que ces
 * déclarations citent à leur tour, sur deux niveaux.
 */
function referencedDeclarations(docgen) {
  if (!docgen?.file) return []
  const sources = new Map()
  const read = (file) => {
    if (!sources.has(file)) {
      let content = null
      try {
        content = readFileSync(file, 'utf8')
      } catch {
        /* Le DS a bougé depuis le démarrage de Storybook : rien à compléter. */
      }
      sources.set(file, content)
    }
    return sources.get(file)
  }
  // Cherché d'abord dans le fichier d'où vient le nom : un type déclaré à côté de celui
  // qui le cite, dans un fichier que le composant n'importe pas lui-même, se trouve là.
  const locate = (name, file) => {
    const source = read(file)
    if (!source) return null
    const local = declarationOf(source, name)
    if (local) return { declaration: local, file }
    const from = new RegExp(`import\\s+(?:type\\s+)?\\{[^}]*\\b${name}\\b[^}]*\\}\\s+from\\s+['"](\\.[^'"]+)['"]`).exec(source)
    if (!from) return null
    const base = resolve(dirname(file), from[1])
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
      const content = read(candidate)
      const found = content && declarationOf(content, name)
      if (found) return { declaration: found, file: candidate }
    }
    return null
  }

  const seen = new Set()
  const found = []
  let pending = [...new Set(docgen.props.flatMap((prop) => typeNames(prop.type)))].map((name) => [name, docgen.file])
  for (let level = 0; level < 3 && pending.length > 0; level++) {
    const next = []
    for (const [name, file] of pending) {
      if (seen.has(name)) continue
      seen.add(name)
      const hit = locate(name, file) ?? (file === docgen.file ? null : locate(name, docgen.file))
      if (!hit) continue
      found.push(hit.declaration)
      const body = hit.declaration.replace(/^[^]*?\b(?:interface|type)\s+\w+/, '')
      next.push(...typeNames(body).map((cited) => [cited, hit.file]))
    }
    pending = next
  }

  // Au-delà, ce n'est plus un complément de fiche mais un fichier recopié : l'agent a le
  // chemin du source pour y aller lui-même.
  const kept = []
  let total = 0
  for (const declaration of found) {
    if (total + declaration.length > MAX_TYPES_CHARS) break
    kept.push(declaration)
    total += declaration.length
  }
  return kept
}

function renderComponent(entry) {
  const docgen = docgenOf(entry)
  const lines = [`# ${entry.name}`, '', `Stories : ${entry.path}`]
  if (docgen?.file) lines.push(`Source : ${docgen.file}`)
  if (entry.import) lines.push('', '```tsx', entry.import.trim(), '```')
  const about = [docgen?.description, entry.description].filter((part) => part?.trim())
  if (about.length > 0) lines.push('', ...[...new Set(about.map((part) => part.trim()))])
  const tags = Object.entries(entry.jsDocTags ?? {})
  if (tags.length > 0) lines.push('', ...tags.map(([tag, values]) => `@${tag} ${[values].flat().join(', ')}`))

  if (docgen && docgen.props.length > 0) {
    lines.push('', '## Props')
    for (const prop of docgen.props) {
      const defaults = prop.defaultValue !== null ? ` = ${prop.defaultValue}` : ''
      lines.push(`- \`${prop.name}${prop.required ? '' : '?'}: ${prop.type}\`${defaults}${prop.description ? ` — ${prop.description}` : ''}`)
    }
  }
  if (docgen?.composes.length) lines.push('', `Accepte aussi les props de : ${docgen.composes.join(', ')}.`)
  if (docgen?.error) lines.push('', `Props non lues : ${docgen.error}`)

  const declarations = referencedDeclarations(docgen)
  if (declarations.length > 0) {
    lines.push('', '## Types cités par les props', '```ts', declarations.join('\n\n'), '```')
  }

  const stories = entry.stories ?? []
  if (stories.length > 0) {
    lines.push('', '## Stories')
    for (const story of stories) {
      lines.push('', `### ${story.name}`)
      if (story.description) lines.push(story.description.trim())
      if (story.snippet) lines.push('```tsx', story.snippet.trim(), '```')
    }
  }
  return clip(lines.join('\n'), MAX_THREAD_CHARS)
}

/**
 * La ligne que le DS ajoute à la fin de son `.storybook/main.ts`. Recopiée de
 * `design-system/storybooks.ts`, que ce `.mjs` ne peut pas importer.
 */
const DESIGN_SYSTEM_LINE =
  'export default process.env.SOLERA_STORYBOOK ? (await import(process.env.SOLERA_STORYBOOK)).default(config) : config'

/** Le temps que Storybook indexe un fichier qui vient d'être écrit. */
const PROTOTYPE_INDEX_WAIT_MS = 10_000

/**
 * L'aperçu d'un prototype : la story, cherchée dans l'index de Storybook, et son
 * adresse sous le relais de Solera. C'est l'interface qui l'ouvre dans la vue Web, en
 * lisant cette adresse dans le résultat de l'outil.
 */
async function showPrototype(args) {
  const ready = await designSystemReady()
  if (ready.error) return { ...text(ready.error), isError: true }
  const { state } = ready
  const scope = prototypeScope(state)
  if (!scope.own || !state.base) {
    return { ...text("Ce Storybook ne connaît pas de dossier de prototypes : Solera doit être redémarré pour le lui donner."), isError: true }
  }
  if (state.hooked === false) {
    return {
      ...text(
        `Le Storybook du design system (${seenPath(state.path)}) ne charge pas les prototypes : son \`.storybook/main.ts\` doit finir par cette ligne, à la place de son \`export default config\` :\n\n\`\`\`ts\n${DESIGN_SYSTEM_LINE}\n\`\`\`\n\nC'est une modification du DS, pas du projet : demande-la à l'utilisateur plutôt que de la faire.`,
      ),
      isError: true,
    }
  }
  const requested = typeof args.file === 'string' ? args.file.trim() : ''
  if (!requested) return { ...text('Le paramètre `file` est requis.'), isError: true }
  const file = resolve(scope.own, hostPath(requested))
  if (!scope.isOwn(file)) {
    return { ...text(`Un prototype de ce projet vit dans \`${seenPath(scope.own)}\`, et \`${seenPath(file)}\` n'y est pas.`), isError: true }
  }
  try {
    statSync(file)
  } catch {
    return { ...text(`Aucun fichier \`${seenPath(file)}\`.`), isError: true }
  }

  const deadline = Date.now() + PROTOTYPE_INDEX_WAIT_MS
  let stories = []
  for (;;) {
    stories = (await storyIndex(state)).filter(
      (entry) => entry.type === 'story' && resolve(state.path, entry.importPath) === file,
    )
    if (stories.length > 0 || Date.now() > deadline) break
    await new Promise((done) => setTimeout(done, 500))
  }
  if (stories.length === 0) {
    // Un fichier que Storybook n'a pas su lire figure au manifeste avec son erreur.
    const components = await designSystemManifest('components')
    const broken = components.error
      ? null
      : Object.values(components.data.components ?? {}).find(
          (entry) => entry.error && resolve(state.path, entry.path) === file,
        )
    const reason = broken
      ? `Storybook n'a pas su le lire :\n\n${broken.error?.message ?? broken.error?.name ?? ''}`
      : "Storybook ne l'a pas indexé : son nom doit finir par `.stories.tsx` (ou `.ts`, `.jsx`, `.js`), et il doit exporter par défaut un `meta` et au moins une story."
    return { ...text(`Aucune story dans \`${seenPath(file)}\`. ${reason}\n\nLe journal du Storybook est ${seenPath(state.log)}.`), isError: true }
  }

  const wanted = typeof args.story === 'string' ? args.story.trim() : ''
  const story =
    (wanted && stories.find((entry) => entry.exportName === wanted || entry.name === wanted)) || stories[0]
  if (wanted && story.exportName !== wanted && story.name !== wanted) {
    return {
      ...text(`Aucune story « ${wanted} » dans ce fichier. Elles sont : ${stories.map((entry) => entry.exportName ?? entry.name).join(', ')}.`),
      isError: true,
    }
  }
  const url = `${state.base}iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`
  const lines = [
    `Aperçu de « ${story.title} › ${story.name} » ouvert dans la vue Web.`,
    '',
    `URL: ${url}`,
  ]
  if (story.tags?.includes('candidate')) {
    lines.push('', 'Story taguée `candidate` : dis à l\'utilisateur quel composant manque au DS et pourquoi.')
  }
  const others = stories.filter((entry) => entry !== story)
  if (others.length > 0) {
    lines.push('', `Autres stories du fichier : ${others.map((entry) => entry.exportName ?? entry.name).join(', ')}.`)
  }
  lines.push('', "Tu ne vois pas le rendu : une erreur d'exécution s'affiche dans l'aperçu, pas ici. Demande à l'utilisateur ce qu'il voit si un doute subsiste.")
  return text(lines.join('\n'))
}

// --- mode global ------------------------------------------------------------------

/**
 * Les projets que le mode global sert : ceux que le compte voit dans l'interface (les
 * siens et les partagés), restreints à la liste blanche s'il y en a une. Les deux
 * filtres se composent, comme pour un jeton d'API : un compte emprunté ne s'élargit pas.
 */
function visibleProjects() {
  return db
    .prepare(
      `SELECT id, name FROM projects
       WHERE archived_at IS NULL AND (owner_id = ? OR visibility = 'shared')
       ORDER BY position, name`,
    )
    .all(USER.id)
    .filter((row) => ALLOWED_PROJECTS.length === 0 || ALLOWED_PROJECTS.includes(row.id))
}

function listProjects() {
  const visible = new Set(visibleProjects().map((row) => row.id))
  return db
    .prepare(
      `SELECT p.id AS id, p.name AS name, p.workspace_path AS path,
              sum(CASE WHEN ${WORKING} THEN 1 ELSE 0 END) AS working,
              max(c.updated_at) AS lastActivity
       FROM projects AS p
       LEFT JOIN conversations AS c ON c.project_id = p.id AND c.archived_at IS NULL
       GROUP BY p.id
       ORDER BY p.position, p.name`,
    )
    .all()
    .filter((row) => visible.has(row.id))
}

function renderProjects(rows) {
  if (rows.length === 0) return 'Aucun projet que ce compte voie dans cette instance.'
  return [
    `${rows.length} projet(s) :`,
    ...rows.map(
      (row) =>
        `- ${row.name} (id ${row.id}) — ${seenPath(row.path)}${row.working ? ` — ${row.working} session(s) en train de travailler` : ''}${row.lastActivity ? ` — dernière activité ${ago(row.lastActivity)}` : ' — aucune conversation'}`,
    ),
  ].join('\n')
}

/**
 * Le projet d'un appel du mode global, posé dans `PROJECT_ID` et `MEMORY_DIR`, ou le
 * refus à rendre. Par identifiant, par nom exact, sinon par nom approchant s'il n'y en
 * a qu'un : deviner entre deux serait écrire dans le mauvais projet.
 */
function selectProject(name, args) {
  PROJECT_ID = null
  MEMORY_DIR = ''
  const mode = GLOBAL_PROJECT_PARAM[name]
  const wanted = typeof args?.project === 'string' ? args.project.trim() : ''
  if (mode === 'none' || (mode === 'optional' && !wanted)) {
    // Sans projet, la mémoire est celle du compte : la même que ses fils libres, qui
    // sont eux aussi hors de tout projet (`memory/store.ts`, `freeThreadMemoryDir`).
    if (MEMORY_ROOT) MEMORY_DIR = join(MEMORY_ROOT, 'threads', USER.id)
    return null
  }
  if (!wanted) {
    return { ...text("Le paramètre `project` est requis : le nom ou l'identifiant d'un projet, voir list_projects."), isError: true }
  }
  const rows = visibleProjects()
  const lower = wanted.toLowerCase()
  let found = rows.filter((row) => row.id === wanted)
  if (found.length === 0) found = rows.filter((row) => row.name.toLowerCase() === lower)
  if (found.length === 0) found = rows.filter((row) => row.name.toLowerCase().includes(lower))
  if (found.length !== 1) {
    return {
      ...text(
        found.length === 0
          ? `Aucun projet « ${wanted} ». list_projects donne les noms et identifiants.`
          : `Plusieurs projets répondent à « ${wanted} » : ${found.map((row) => `${row.name} (${row.id})`).join(', ')}. Précise.`,
      ),
      isError: true,
    }
  }
  PROJECT_ID = found[0].id
  if (MEMORY_ROOT) MEMORY_DIR = join(MEMORY_ROOT, 'projects', PROJECT_ID)
  return null
}

/**
 * Une session que le compte du mode global peut lire, ou null : dans un projet qu'il
 * voit, ou un de ses fils libres quand aucune liste blanche ne le borne. `owned` exige
 * en plus qu'elle soit à lui, pour écrire : un projet partagé se lit à plusieurs mais
 * ne s'écrit pas à plusieurs, comme dans l'interface et l'API.
 */
function globalConversation(id, owned) {
  const row = db
    .prepare(
      `SELECT c.id AS id, c.project_id AS projectId, c.user_id AS userId, c.title AS title,
              c.agent AS agent, c.status AS status, c.background_count AS background,
              c.loop_count AS loops, c.updated_at AS updatedAt, c.archived_at AS archivedAt,
              w.name AS worktree
       FROM conversations AS c LEFT JOIN worktrees AS w ON w.id = c.worktree_id
       WHERE c.id = ?`,
    )
    .get(id)
  if (!row) return null
  const visible =
    row.projectId === null
      ? row.userId === USER.id && ALLOWED_PROJECTS.length === 0
      : visibleProjects().some((project) => project.id === row.projectId)
  if (!visible || (owned && row.userId !== USER.id)) return null
  return row
}

/**
 * L'état présent d'une session, replié depuis la fin de son journal. Doit rester
 * d'accord avec `digest` de `apps/server/src/http/v1/task-view.ts` : mêmes types lus,
 * même fenêtre, même règle pour la sollicitation ouverte.
 */
const DIGEST_TYPES = [
  'tool.started', 'tool.completed', 'message.completed',
  'permission.requested', 'permission.resolved', 'question.requested', 'question.resolved',
  'plan.review_requested', 'plan.review_resolved', 'elicitation.requested', 'elicitation.resolved',
]
const DIGEST_WINDOW = 300
const PROMPT_KINDS = {
  'permission.requested': 'permission',
  'question.requested': 'question',
  'plan.review_requested': 'plan',
  'elicitation.requested': 'elicitation',
}
const RESOLVED_TYPES = new Set(['permission.resolved', 'question.resolved', 'plan.review_resolved', 'elicitation.resolved'])

function digestSession(id) {
  const rows = db
    .prepare(
      `SELECT type, ts, payload FROM events
       WHERE conversation_id = ? AND type IN (${DIGEST_TYPES.map(() => '?').join(', ')})
       ORDER BY seq DESC LIMIT ${DIGEST_WINDOW}`,
    )
    .all(id, ...DIGEST_TYPES)
  const completed = new Set()
  const resolved = new Set()
  let activity = null
  let pending = null
  for (const row of rows) {
    const event = JSON.parse(row.payload)
    if (event.type === 'tool.completed') {
      completed.add(event.toolCallId)
    } else if (event.type === 'tool.started') {
      if (!activity && !completed.has(event.toolCallId)) activity = { name: event.name, at: row.ts }
    } else if (RESOLVED_TYPES.has(event.type)) {
      resolved.add(event.requestId)
    } else if (PROMPT_KINDS[event.type] && !pending && !resolved.has(event.requestId)) {
      pending = { kind: PROMPT_KINDS[event.type], requestId: event.requestId, at: row.ts, event }
    }
  }
  return { activity, pending }
}

/** La sollicitation ouverte, avec ce qu'il faut pour y répondre. */
function renderPending(pending) {
  const { event } = pending
  const head = `Elle attend ta réponse (${pending.kind}, request_id ${pending.requestId}, ${ago(pending.at)}) :`
  if (pending.kind === 'permission') {
    return `${head}\n  Permission pour l'outil ${event.toolName}${event.input !== undefined ? `, entrée ${clip(JSON.stringify(event.input), 600)}` : ''}.\n  reply_session avec decision allowed ou denied, et scope once ou session.`
  }
  if (pending.kind === 'question') {
    const questions = (event.questions ?? []).map((question) => {
      const options = (question.options ?? []).map((option) => `« ${option.label}${option.description ? ` : ${option.description}` : ''} »`).join(', ')
      return `  - [${question.id}] ${question.question}${options ? ` Options : ${options}.` : ''}${question.multiSelect ? ' Plusieurs réponses possibles.' : ''}${question.allowOther ? ' Réponse libre acceptée.' : ''}`
    })
    return `${head}\n${questions.join('\n')}\n  reply_session avec answers { "<id>": ["réponse"] }, ou status cancelled.`
  }
  if (pending.kind === 'plan') {
    const follow = (event.followUpOptions ?? []).map((option) => `${option.id} (${option.label})`).join(', ')
    return `${head}\n  Plan proposé :\n${clip(event.plan ?? '', 4000)}\n  reply_session avec decision approved ou rejected${follow ? `, et followUpMode parmi ${follow}` : ''}.`
  }
  return `${head}\n  Saisie demandée : ${event.message ?? ''}${event.requestedSchema ? `\n  Schéma : ${clip(JSON.stringify(event.requestedSchema), 1500)}` : ''}\n  reply_session avec action accept et content, ou action decline.`
}

/** L'en-tête d'état que read_conversation pose sur le fil en mode global. */
function renderSessionState(row) {
  const { activity, pending } = digestSession(row.id)
  const lines = [
    `État : ${describeActivity(row)}, ${row.projectId ? (row.worktree ? `worktree ${row.worktree}` : 'racine du projet') : 'fil libre'}, dernière activité ${ago(row.updatedAt)}.`,
  ]
  if (row.status === 'running' && activity) lines.push(`En train d'appeler l'outil ${activity.name} (depuis ${ago(activity.at)}).`)
  if (pending) lines.push(renderPending(pending))
  else if (!isWorking(row)) lines.push('Elle est au repos : send_session_message la fait reprendre, avec son contexte.')
  return lines.join('\n')
}

/**
 * Attend que la session ait fini son tour, ou qu'elle s'arrête sur une question.
 *
 * Un message vient souvent d'être envoyé : le statut ne passe à `running` qu'après un
 * court délai, et rendre tout de suite « au repos » ferait rater le tour entier.
 */
async function waitForSession(id, seconds) {
  const deadline = Date.now() + seconds * 1000
  const grace = Date.now() + 3000
  let row = globalConversation(id, false)
  while (row && Date.now() < deadline) {
    if ((!isWorking(row) || row.status === 'awaiting_input') && Date.now() >= grace) return { row, timedOut: false }
    await new Promise((done) => setTimeout(done, 1000))
    row = globalConversation(id, false)
  }
  return { row, timedOut: Boolean(row) }
}

/**
 * Les outils dont le mode global change le sens, ou qui n'existent que là. Rend null
 * pour laisser `callTool` traiter les autres comme d'ordinaire, le projet de l'appel
 * déjà posé par `selectProject`.
 */
async function callGlobalTool(name, args) {
  if (name === 'list_projects') return text(renderProjects(listProjects()))

  if (name === 'read_conversation') {
    const id = typeof args?.id === 'string' ? sessionId(args.id) : ''
    let row = id ? globalConversation(id, false) : null
    if (!row) return { ...text(`Aucune conversation « ${id} » que ce compte voie. list_sessions donne leurs identifiants.`), isError: true }
    let waited = ''
    if (Number.isInteger(args?.wait_seconds) && args.wait_seconds > 0) {
      const seconds = Math.min(args.wait_seconds, MAX_WAIT_SECONDS)
      const result = await waitForSession(id, seconds)
      if (!result.row) return { ...text(`La conversation « ${id} » n'est plus visible.`), isError: true }
      row = result.row
      if (result.timedOut) waited = `Toujours au travail après ${seconds} s : rappelle read_conversation avec wait_seconds pour attendre encore.\n`
    }
    PROJECT_ID = row.projectId
    const found = readConversation(id)
    const thread = found ? renderThread(found, Number.isInteger(args?.before) ? args.before : null) : ''
    return text(`${waited}${renderSessionState(row)}\n\n${thread}`)
  }

  if (name === 'send_session_message' || name === 'interrupt_session' || name === 'reply_session') {
    const id = (name === 'send_session_message' ? args?.to : args?.session) ?? ''
    const target = typeof id === 'string' && id.trim() ? globalConversation(id.trim(), true) : null
    if (!target) {
      return { ...text(`Aucune session « ${id} » à toi. list_sessions donne celles qui existent.`), isError: true }
    }
    if (target.archivedAt !== null) {
      return { ...text(`La session « ${target.title} » est archivée : désarchive-la dans Solera pour lui écrire.`), isError: true }
    }
    PROJECT_ID = target.projectId
    if (name === 'send_session_message') {
      const body = typeof args?.body === 'string' ? args.body.trim() : ''
      if (!body) return { ...text('Le paramètre `body` est requis.'), isError: true }
      if (body.length > MAX_LAUNCH_PROMPT_CHARS) {
        return { ...text(`Message trop long (${body.length} caractères, ${MAX_LAUNCH_PROMPT_CHARS} au plus).`), isError: true }
      }
      return requestDaemon('message_session', { session: target.id, body })
    }
    if (name === 'interrupt_session') return requestDaemon(name, { session: target.id })
    return requestDaemon(name, { ...args, session: target.id })
  }

  return null
}

async function callTool(name, args) {
  if (GLOBAL) {
    const handled = await callGlobalTool(name, args)
    if (handled) return handled
  }

  if (name === 'search_history') {
    const query = typeof args?.query === 'string' ? args.query : ''
    if (!query.trim()) return { ...text('Le paramètre `query` est requis.'), isError: true }

    const asked = Number.isInteger(args?.limit) ? args.limit : 10
    const limit = Math.min(Math.max(asked, 1), 50)
    return text(renderSearch(query, searchHistory(query, limit)))
  }

  if (name === 'read_conversation') {
    const id = typeof args?.id === 'string' ? sessionId(args.id) : ''
    const found = id ? readConversation(id) : null
    if (!found) {
      return {
        ...text(`Aucune conversation « ${id} » dans ce projet.`),
        isError: true,
      }
    }
    const before = Number.isInteger(args?.before) ? args.before : null
    return text(renderThread(found, before))
  }

  if (name === 'list_sessions') {
    const asked = Number.isInteger(args?.within_minutes) ? args.within_minutes : RECENT_MINUTES
    const within = Math.min(Math.max(asked, 1), 60 * 24 * 7)
    return text(renderSessions(listSessions(within), within))
  }

  if (name === 'find_file_edits') {
    // Le journal garde les chemins tels que l'hôte les lit.
    const path = typeof args?.path === 'string' && args.path.trim() ? hostPath(args.path.trim()) : null
    const asked = Number.isInteger(args?.within_minutes) ? args.within_minutes : EDIT_MINUTES
    const withinMinutes = Math.min(Math.max(asked, 1), 60 * 24 * 7)
    const rows = findFileEdits({ path, withinMinutes })
    // Sondé seulement quand la fenêtre ne rend rien : c'est le seul cas où la réponse
    // risque de se lire comme « personne n'y a touché ».
    const older =
      rows.length === 0
        ? oldestOutsideWindow({
            path: path ? path.replace(/^\.\//, '') : null,
            byName: false,
            withinMinutes,
          })
        : null
    return text(renderFileEdits(rows, { path, withinMinutes, older }))
  }

  if (name === 'list_actions') {
    return text(renderActions(listActions()))
  }

  if (name === 'list_cards') {
    const column = typeof args?.column === 'string' && COLUMN_LABELS[args.column] ? args.column : null
    return text(renderCards(listCards(column), column))
  }

  if (name === 'read_card') {
    const number = Number.isInteger(args?.number) ? args.number : null
    if (number === null) {
      return { ...text('Le paramètre `number` est requis, et doit être un entier.'), isError: true }
    }
    const card = readCard(number)
    if (!card) {
      return {
        ...text(`Aucune carte #${number} dans ce projet. Appeler list_cards pour voir celles qui existent.`),
        isError: true,
      }
    }
    return text(renderCard(card))
  }

  if (name === 'add_card_note') {
    const body = typeof args?.body === 'string' ? args.body.trim() : ''
    if (!body) return { ...text('Le paramètre `body` est requis.'), isError: true }

    // La carte que `card` désigne, sinon celle de la conversation. Une note s'ajoute et
    // ne défait rien, d'où toutes les cartes du projet (#66) ; en mode global, `card` est
    // requis, l'appelant n'ayant pas de conversation rattachée.
    const named = args?.card !== undefined
    if (named && !Number.isInteger(args.card)) {
      return { ...text('Le paramètre `card` est le numéro de la carte, sans le `#`.'), isError: true }
    }
    const card = named ? readCard(args.card) : GLOBAL ? null : currentCard()
    if (!card) {
      return {
        ...text(
          named || GLOBAL
            ? `Aucune carte #${args?.card ?? '?'} dans ce projet. list_cards donne leurs numéros.`
            : "Cette conversation n'est rattachée à aucune carte. Donne `card` pour écrire sur une autre, ou rattache-la d'abord avec link_card si c'est bien son sujet.",
        ),
        isError: true,
      }
    }

    addCardNote(card.id, body)
    return text(`Note ajoutée à la carte #${card.number} « ${card.title} ».`)
  }

  if (name === 'set_project_image') {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!path) return { ...text('Le paramètre `path` est requis.'), isError: true }
    const provisional = args?.provisional === true

    const file = resolve(hostPath(path))
    let data
    try {
      // La taille avant la lecture : un chemin qui désigne par erreur une vidéo ou une
      // archive ne doit pas passer par la mémoire pour être refusé.
      const info = statSync(file)
      if (!info.isFile()) return { ...text(`${seenPath(file)} n'est pas un fichier.`), isError: true }
      if (info.size > MAX_PROJECT_IMAGE_BYTES) {
        return {
          ...text(
            `Image trop lourde (${Math.round(info.size / 1024)} Ko, ${MAX_PROJECT_IMAGE_BYTES / 1024} Ko au plus). Elle s'affiche en quelques dizaines de pixels : réduis-la à 256 pixels de côté et recommence.`,
          ),
          isError: true,
        }
      }
      data = readFileSync(file)
    } catch (error) {
      return { ...text(`Lecture de ${seenPath(file)} impossible : ${error.message}`), isError: true }
    }

    const mimeType = sniffProjectImage(data)
    if (!mimeType) {
      return {
        ...text(`${seenPath(file)} n'est pas une image reconnue. Formats acceptés : PNG, JPEG, GIF, WebP, SVG.`),
        isError: true,
      }
    }

    setProjectImage(mimeType, data, provisional)
    return text(
      provisional
        ? "Image du projet posée, marquée provisoire : les sessions suivantes se verront rappeler de la remplacer quand le projet aura un vrai logo."
        : 'Image du projet mise à jour.',
    )
  }

  if (name === 'share_artifact') {
    const path = typeof args?.path === 'string' ? args.path.trim() : ''
    if (!path) return { ...text('Le paramètre `path` est requis.'), isError: true }
    if (!ARTIFACT_URL || !ARTIFACT_TOKEN) {
      return { ...text("Cette session ne peut pas livrer de fichier : Solera n'a pas de quoi le recevoir."), isError: true }
    }
    const caption = typeof args?.caption === 'string' ? args.caption.trim().slice(0, 500) : ''

    const file = resolve(hostPath(path))
    let data
    try {
      // La taille avant la lecture : un chemin qui désigne par erreur un énorme fichier ne
      // doit pas passer par la mémoire pour être refusé.
      const info = statSync(file)
      if (!info.isFile()) return { ...text(`${seenPath(file)} n'est pas un fichier.`), isError: true }
      if (info.size === 0) return { ...text(`${seenPath(file)} est vide.`), isError: true }
      if (info.size > MAX_ARTIFACT_BYTES) {
        return {
          ...text(
            `Fichier trop lourd (${Math.round(info.size / 1024 / 1024)} Mo, ${MAX_ARTIFACT_BYTES / 1024 / 1024} Mo au plus). Compresse-le ou réduis-le, puis recommence.`,
          ),
          isError: true,
        }
      }
      data = readFileSync(file)
    } catch (error) {
      return { ...text(`Lecture de ${seenPath(file)} impossible : ${error.message}`), isError: true }
    }

    // Les octets partent, jamais le chemin : le serveur ne lit rien de ce que l'agent désigne.
    const form = new FormData()
    form.append('file', new Blob([data]), basename(file))
    let response
    try {
      response = await fetch(`${ARTIFACT_URL}/api/v1/mcp/artifacts${caption ? `?caption=${encodeURIComponent(caption)}` : ''}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ARTIFACT_TOKEN}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      })
    } catch (error) {
      return { ...text(`Solera ne répond pas : ${error.message}`), isError: true }
    }
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      return { ...text(`Solera a refusé le fichier (${response.status}) : ${(body?.message ?? 'erreur inconnue').replace(/\{(\w+)\}/g, (_, key) => body?.params?.[key] ?? key)}`), isError: true }
    }
    const artifact = await response.json()
    return text(
      JSON.stringify({
        artifact,
        message: `« ${artifact.filename} » est livré : l'utilisateur le voit dans le fil et peut le télécharger.`,
      }),
    )
  }

  if (name === 'send_session_message') {
    const to = typeof args?.to === 'string' ? args.to.trim() : ''
    const body = typeof args?.body === 'string' ? args.body.trim() : ''
    const replyTo = typeof args?.reply_to === 'string' && args.reply_to.trim() ? args.reply_to.trim() : null
    if (!to || !body) return { ...text('Les paramètres `to` et `body` sont requis.'), isError: true }
    if (body.length > MAX_PEER_MESSAGE_CHARS) {
      return {
        ...text(`Message trop long (${body.length} caractères, ${MAX_PEER_MESSAGE_CHARS} au plus). Résume, ou mets le détail dans un fichier et donne son chemin.`),
        isError: true,
      }
    }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : elle ne peut pas signer un message."), isError: true }
    }
    if (to === CURRENT_CONVERSATION) {
      return { ...text("C'est l'identifiant de cette conversation-ci."), isError: true }
    }

    const peer = peerConversation(to)
    if (!peer) {
      return {
        ...text(`Aucune conversation « ${to} » dans ce projet. Appeler list_sessions pour voir celles qui existent.`),
        isError: true,
      }
    }
    if (peer.archivedAt !== null) {
      return { ...text(`La conversation « ${peer.title} » est archivée : personne ne lira ce message.`), isError: true }
    }

    const id = sendSessionMessage({ to, body, replyTo })
    if (peer.status === 'running' || peer.status === 'awaiting_input') {
      return text(
        `Message ${id} déposé pour « ${peer.title} » (${peer.agent}). Elle travaille en ce moment : il lui sera remis dans son tour, ou juste après. Si tu attends sa réponse, termine ton tour : elle te relancera.`,
      )
    }

    const held = predictHold(to, replyTo)
    if (held) {
      const why = held === 'loop'
        ? `votre échange compte déjà ${MAX_HOPS} allers-retours`
        : `elle a déjà été relancée ${WAKES_PER_HOUR} fois dans l'heure par d'autres sessions`
      return text(
        `Message ${id} déposé pour « ${peer.title} », mais il ne la relancera pas : ${why}. Il est retenu, et son fil le montre jusqu'à ce qu'une personne le remette ou l'écarte ; il lui sera aussi remis si elle se remet à travailler. Ne compte pas sur une réponse rapide, et ne renvoie pas le message.`,
      )
    }
    return text(
      `Message ${id} déposé pour « ${peer.title} » (${peer.agent}). Elle est ${STATUS_LABELS[peer.status] ?? peer.status} : Solera va la relancer pour qu'elle le lise. Si tu attends sa réponse, termine ton tour : elle te relancera.`,
    )
  }

  if (name === 'broadcast_session_message') {
    const body = typeof args?.body === 'string' ? args.body.trim() : ''
    if (!body) return { ...text('Le paramètre `body` est requis.'), isError: true }
    if (body.length > MAX_PEER_MESSAGE_CHARS) {
      return {
        ...text(`Annonce trop longue (${body.length} caractères, ${MAX_PEER_MESSAGE_CHARS} au plus).`),
        isError: true,
      }
    }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : elle ne peut pas signer une annonce."), isError: true }
    }
    const sent = broadcast(body)
    return text(
      sent === 0
        ? "Aucune autre session de ce projet ne travaille en ce moment : l'annonce n'a été envoyée à personne."
        : `Annonce déposée pour ${sent} session(s) en train de travailler. Elle leur sera remise dans leur tour ; celles qui auront fini d'ici là ne la recevront pas.`,
    )
  }

  if (name === 'notify_when_done') {
    const target = typeof args?.session === 'string' ? args.session.trim() : ''
    if (!target) return { ...text('Le paramètre `session` est requis.'), isError: true }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas qui prévenir."), isError: true }
    }
    if (target === CURRENT_CONVERSATION) {
      return { ...text("C'est l'identifiant de cette conversation-ci."), isError: true }
    }
    const peer = peerConversation(target)
    if (!peer) {
      return {
        ...text(`Aucune conversation « ${target} » dans ce projet. Appeler list_sessions pour voir celles qui existent.`),
        isError: true,
      }
    }
    if (!isWorking(peer) && peer.status !== 'awaiting_input') {
      return text(
        `« ${peer.title} » ne travaille pas : elle est ${STATUS_LABELS[peer.status] ?? peer.status}. Il n'y a rien à attendre ; read_conversation dit où elle s'est arrêtée.`,
      )
    }
    const created = watch(target)
    const pause = peer.status === 'awaiting_input'
      ? " Elle attend en ce moment une réponse de l'utilisateur : la surveillance ne se déclenchera qu'après."
      : ''
    return text(
      `${created ? 'Surveillance posée' : 'Une surveillance était déjà posée'} sur « ${peer.title} ». Tu seras relancé quand elle aura fini.${pause} Termine ton tour maintenant si tu n'as rien d'autre à faire en attendant.`,
    )
  }

  if (name === 'read_session_messages') {
    const withId = typeof args?.with === 'string' && args.with.trim() ? args.with.trim() : null
    return text(renderPeerMessages(readSessionMessages(withId)))
  }

  if (name === 'count_active_sessions') {
    return text(renderCount(countActiveSessions()))
  }

  if (name === 'rename_session') {
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas laquelle renommer."), isError: true }
    }
    // Revalidé par le daemon ; ici, pour que le modèle lise tout de suite quoi corriger.
    const title = typeof args?.title === 'string' ? args.title.trim() : ''
    if (!title || title.length > MAX_SESSION_TITLE_CHARS || /[\u0000-\u001f\u007f]/u.test(title)) {
      return {
        ...text(`Le paramètre \`title\` est un titre sur une ligne, de 1 à ${MAX_SESSION_TITLE_CHARS} caractères.`),
        isError: true,
      }
    }
    return requestDaemon(name, { title })
  }

  if (name === 'request_review' || name === 'submit_review') {
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas quelle revue suivre."), isError: true }
    }
    if (name === 'request_review') {
      const pr = typeof args?.pr === 'number' ? String(args.pr) : typeof args?.pr === 'string' ? args.pr.trim() : ''
      if (!pr) return { ...text('Le paramètre `pr` est requis : le numéro ou l’URL de ta PR.'), isError: true }
      return requestDaemon(name, { pr })
    }
    if (args?.verdict !== 'approve' && args?.verdict !== 'changes') {
      return { ...text('Le paramètre `verdict` vaut `approve` ou `changes`.'), isError: true }
    }
    return requestDaemon(name, { verdict: args.verdict, summary: typeof args?.summary === 'string' ? args.summary : '' })
  }

  if (name === 'move_card') {
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas quelle carte ranger."), isError: true }
    }
    // Revalidé par le daemon, qui seul a la base pour autorité ; ici, pour que le modèle
    // lise tout de suite ce qu'il doit corriger.
    if (!AGENT_CARD_TARGETS.includes(args?.column)) {
      return {
        ...text(
          `Le paramètre \`column\` vaut ${AGENT_CARD_TARGETS.join(', ')}. Terminé et abandonné se demandent avec request_card_change.`,
        ),
        isError: true,
      }
    }
    return requestDaemon(name, {
      column: args.column,
      ...(typeof args?.reason === 'string' ? { reason: args.reason } : {}),
    })
  }

  // Les gestes sur la carte de la conversation (#66) : tout se valide dans le daemon,
  // qui relit la description et la carte au moment d'écrire.
  if (name === 'append_card_description' || name === 'edit_subtasks' || name === 'promote_subtask' || name === 'link_card') {
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas quelle carte toucher."), isError: true }
    }
    if (name === 'append_card_description' && !(typeof args?.text === 'string' && args.text.trim())) {
      return { ...text('Le paramètre `text` est requis.'), isError: true }
    }
    if (name === 'promote_subtask' && !(typeof args?.subtask === 'string' && args.subtask.trim())) {
      return { ...text('Le paramètre `subtask` est le libellé de la sous-tâche.'), isError: true }
    }
    if (name === 'link_card' && !Number.isInteger(args?.card)) {
      return { ...text('Le paramètre `card` est le numéro de la carte, sans le `#`.'), isError: true }
    }
    return requestDaemon(name, args ?? {})
  }

  if (name === 'relate_cards') {
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas qui signe le lien."), isError: true }
    }
    if (args?.kind !== 'related' && args?.kind !== 'duplicate_of') {
      return { ...text('Le paramètre `kind` vaut `related` (liée à) ou `duplicate_of` (doublon de).'), isError: true }
    }
    if (!Number.isInteger(args?.target) || (args?.card !== undefined && !Number.isInteger(args.card))) {
      return { ...text('`target` et `card` sont des numéros de carte, sans le `#`.'), isError: true }
    }
    return requestDaemon(name, args)
  }

  if (name === 'propose_cards') {
    if (!PROPOSE_CARDS) {
      return { ...text(`Outil inconnu : ${name}`), isError: true }
    }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas dans quel fil montrer le brouillon."), isError: true }
    }
    // Revalidé par le daemon, qui seul résout les numéros de carte et les clés.
    if (!Array.isArray(args?.cards) || args.cards.length === 0) {
      return { ...text('Le paramètre `cards` est requis : au moins une carte, avec son `title`.'), isError: true }
    }
    if (args.cards.length > MAX_DRAFT_CARDS) {
      return { ...text(`Trop de cartes dans un brouillon (${args.cards.length}, ${MAX_DRAFT_CARDS} au plus).`), isError: true }
    }
    return requestDaemon(name, args)
  }

  if (name === 'request_card_change') {
    if (!CARD_FILING) {
      return { ...text(`Outil inconnu : ${name}`), isError: true }
    }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas pour qui agir."), isError: true }
    }
    // Validé ici pour que le modèle reçoive tout de suite ce qu'il doit corriger, et
    // revalidé par le daemon, qui seul a la base pour autorité. La raison est le seul
    // champ qu'on refuse sans regarder la carte : sans elle, ce n'est pas une
    // proposition.
    const changes = Array.isArray(args?.changes) ? args.changes : null
    if (!changes || changes.length === 0) {
      return { ...text('Le paramètre `changes` est requis : au moins un {card, reason} et ce qu’il faut changer.'), isError: true }
    }
    if (changes.length > MAX_CARD_CHANGES) {
      return {
        ...text(`Trop de cartes dans une demande (${changes.length}, ${MAX_CARD_CHANGES} au plus). Garde ce qui se décide ensemble.`),
        isError: true,
      }
    }
    for (const change of changes) {
      if (!Number.isInteger(change?.card)) {
        return { ...text('Chaque changement veut un `card` entier : le numéro de la carte, sans le `#`.'), isError: true }
      }
      if (change.column !== undefined && !(typeof change.column === 'string' && COLUMN_LABELS[change.column])) {
        return {
          ...text(`Colonne inconnue pour #${change.card} : ${Object.keys(COLUMN_LABELS).join(', ')}.`),
          isError: true,
        }
      }
      if (!(typeof change?.reason === 'string' && change.reason.trim())) {
        return {
          ...text(`Le champ \`reason\` est requis pour #${change.card} : dis ce que tu as constaté, en une phrase. Une demande sans raison n'est pas une proposition.`),
          isError: true,
        }
      }
    }
    return requestDaemon(name, { changes })
  }

  if (name === 'request_decision') {
    if (!DECISIONS) {
      return { ...text(`Outil inconnu : ${name}`), isError: true }
    }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas pour qui agir."), isError: true }
    }
    // Le daemon refuse aussi, mais le dire ici évite un aller-retour : la réponse revient
    // par la messagerie entre sessions, qui vit dans un projet.
    if (!PROJECT_ID) {
      return {
        ...text(
          "Refusé : une demande de décision exige un projet, et cette conversation n'en a pas — sa réponse revient par la messagerie entre sessions, qui vit dans un projet. Ici, quelqu'un lit le fil : pose ta question dans ta réponse.",
        ),
        isError: true,
      }
    }
    if (!(typeof args?.question === 'string' && args.question.trim())) {
      return { ...text('Le paramètre `question` est requis.'), isError: true }
    }
    return requestDaemon(name, args ?? {})
  }

  if (FILING_TOOLS.has(name)) {
    if (!FILING) {
      return { ...text(`Outil inconnu : ${name}`), isError: true }
    }
    if (!CURRENT_CONVERSATION) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas pour qui agir."), isError: true }
    }
    if (name === 'create_project' && !(typeof args?.path === 'string' && args.path.trim())) {
      return { ...text('Le paramètre `path` est requis : le chemin absolu du dossier, déjà créé.'), isError: true }
    }
    return requestDaemon(name, args ?? {})
  }

  if (
    name === 'create_card' ||
    name === 'start_session' ||
    name === 'list_models' ||
    name === 'schedule_task' ||
    name === 'create_worktree' ||
    name === 'list_worktrees' ||
    name === 'register_action' ||
    name === 'remove_action' ||
    name === 'run_action'
  ) {
    if (!CURRENT_CONVERSATION && !USER) {
      return { ...text("Cette session ne sait pas qui elle est : Solera ne saurait pas pour qui agir."), isError: true }
    }
    if (name === 'create_card' && !(typeof args?.title === 'string' && args.title.trim())) {
      return { ...text('Le paramètre `title` est requis.'), isError: true }
    }
    if (name === 'start_session') {
      const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) return { ...text('Le paramètre `prompt` est requis.'), isError: true }
      if (prompt.length > MAX_LAUNCH_PROMPT_CHARS) {
        return {
          ...text(`Mission trop longue (${prompt.length} caractères, ${MAX_LAUNCH_PROMPT_CHARS} au plus). Mets le détail dans un fichier et cite-le.`),
          isError: true,
        }
      }
    }
    if (name === 'schedule_task') {
      if (!(typeof args?.name === 'string' && args.name.trim())) {
        return { ...text('Le paramètre `name` est requis.'), isError: true }
      }
      const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) return { ...text('Le paramètre `prompt` est requis.'), isError: true }
      if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
        return {
          ...text(`Consigne trop longue (${prompt.length} caractères, ${MAX_SCHEDULE_PROMPT_CHARS} au plus). Mets le détail dans un fichier et cite-le.`),
          isError: true,
        }
      }
      if (typeof args?.check_script === 'string' && args.check_script.length > MAX_CHECK_SCRIPT_CHARS) {
        return { ...text(`Script de vérification trop long (${MAX_CHECK_SCRIPT_CHARS} caractères au plus).`), isError: true }
      }
    }
    if (name === 'create_worktree' && !(typeof args?.branch === 'string' && args.branch.trim())) {
      return { ...text('Le paramètre `branch` est requis, par exemple `fix/titre-tronque`.'), isError: true }
    }
    if ((name === 'remove_action' || name === 'run_action') && !(typeof args?.id === 'string' && args.id.trim())) {
      return { ...text('Le paramètre `id` est requis (voir list_actions).'), isError: true }
    }
    return requestDaemon(name, args ?? {})
  }

  if (DESIGN_SYSTEM_TOOLS.has(name)) {
    if (!DESIGN_SYSTEM_STATE) return { ...text(`Outil inconnu : ${name}`), isError: true }
    if (name === 'list_components') {
      const [components, docs] = await Promise.all([
        designSystemManifest('components'),
        designSystemManifest('docs'),
      ])
      if (components.error) return { ...text(components.error), isError: true }
      const { ds, candidates } = await splitComponents(components)
      return text(renderComponentList(ds, candidates, docs))
    }
    if (name === 'show_prototype') return showPrototype(args ?? {})
    const id = typeof args?.id === 'string' ? args.id.trim() : ''
    if (!id) return { ...text('Le paramètre `id` est requis.'), isError: true }
    if (name === 'read_component') {
      const manifest = await designSystemManifest('components')
      if (manifest.error) return { ...text(manifest.error), isError: true }
      const { ds, candidates } = await splitComponents(manifest)
      const entries = [...ds, ...candidates]
      const found =
        entries.find((entry) => entry.id === id) ??
        entries.find((entry) => entry.name?.toLowerCase() === id.toLowerCase())
      if (!found) {
        return { ...text(`Aucun composant « ${id} » dans le design system. list_components donne les identifiants.`), isError: true }
      }
      return text(renderComponent(found))
    }
    const manifest = await designSystemManifest('docs')
    if (manifest.error) return { ...text(manifest.error), isError: true }
    const page = Object.values(manifest.data.docs ?? {}).find((entry) => entry.id === id)
    if (!page) {
      return { ...text(`Aucune page « ${id} » dans le design system. list_components donne les identifiants.`), isError: true }
    }
    return text(clip(`# ${page.title}\n\nSource : ${page.path}\n\n${page.content ?? ''}`, MAX_THREAD_CHARS))
  }

  if (name === 'read_memory' || name === 'write_memory' || name === 'delete_memory') {
    // La famille « Mémoire » refusée, ou une session sans dossier : les trois outils ne
    // sont pas listés dans ce cas, ce refus est la ceinture du client qui aurait gardé
    // une liste d'avant.
    if (!MEMORY_DIR) return { ...text("La mémoire n'est pas disponible dans cette session."), isError: true }
    const file = typeof args?.file === 'string' ? args.file.trim() : ''

    if (name === 'read_memory') {
      if (!file) {
        const files = memoryFiles()
        if (files.length === 0) return text(`Mémoire vide (${seenPath(MEMORY_DIR)}).`)
        const index = readMemoryFile(MEMORY_INDEX)
        return text(
          [
            `Mémoire ${memoryLabel()}, dans ${seenPath(MEMORY_DIR)} :`,
            index ? `${MEMORY_INDEX} :\n\n${index.trim()}` : `Pas de ${MEMORY_INDEX}.`,
            `Notes : ${files.filter((candidate) => candidate !== MEMORY_INDEX).join(', ') || 'aucune'}.`,
          ].join('\n\n'),
        )
      }
      const content = MEMORY_FILE_PATTERN.test(file) ? readMemoryFile(file) : null
      if (content === null) return { ...text(`Aucune note « ${file} ». read_memory sans \`file\` les liste.`), isError: true }
      return text(content)
    }

    if (!MEMORY_FILE_PATTERN.test(file)) {
      return {
        ...text("`file` doit être un nom de fichier `.md` à plat : lettres, chiffres, points, tirets et soulignés, sans dossier."),
        isError: true,
      }
    }

    if (name === 'delete_memory') {
      if (readMemoryFile(file) === null) return { ...text(`Aucune note « ${file} ».`), isError: true }
      rmSync(join(MEMORY_DIR, file), { force: true })
      if (file !== MEMORY_INDEX) {
        const index = readMemoryFile(MEMORY_INDEX)
        if (index !== null) {
          const kept = index.split('\n').filter((line) => !line.includes(`](${file})`))
          writeFileSync(join(MEMORY_DIR, MEMORY_INDEX), kept.join('\n'))
        }
      }
      return text(`Note « ${file} » retirée de la mémoire.`)
    }

    if (typeof args?.content !== 'string') return { ...text('Le paramètre `content` est requis.'), isError: true }
    if (args.content.length > MAX_MEMORY_FILE_CHARS) {
      return { ...text(`Note trop longue (${args.content.length} caractères, ${MAX_MEMORY_FILE_CHARS} au plus).`), isError: true }
    }
    mkdirSync(MEMORY_DIR, { recursive: true })
    writeFileSync(join(MEMORY_DIR, file), args.content)
    const indexed = file !== MEMORY_INDEX && indexNote(file, args.content)
    return text(
      `Note « ${file} » écrite dans la mémoire ${memoryLabel()}${indexed ? `, et ajoutée à ${MEMORY_INDEX}` : ''}. Les sessions suivantes, quel que soit leur CLI, la verront.`,
    )
  }

  if (name === 'read_instructions') {
    const target = instructionsTarget(args, false)
    if (target.refusal) return { ...text(target.refusal), isError: true }
    const row = readInstructionsRow(target.projectId)
    if (!row?.content.trim()) return text(`SOLERA.md, ${scopeLabel(target.scope)} : vide.`)
    return text(`SOLERA.md, ${scopeLabel(target.scope)} (${row.content.length} caractères) :\n\n${row.content}`)
  }

  if (name === 'edit_instructions' || name === 'write_instructions') {
    const target = instructionsTarget(args, true)
    if (target.refusal) return { ...text(target.refusal), isError: true }

    let transform
    if (name === 'write_instructions') {
      if (typeof args?.content !== 'string') return { ...text('Le paramètre `content` est requis.'), isError: true }
      transform = () => args.content
    } else {
      const oldText = typeof args?.old_text === 'string' ? args.old_text : null
      const newText = typeof args?.new_text === 'string' ? args.new_text : null
      if (oldText === null || newText === null) {
        return { ...text('Les paramètres `old_text` et `new_text` sont requis.'), isError: true }
      }
      transform = (current) => {
        if (oldText === '') {
          const before = current.trimEnd()
          return before ? `${before}\n${newText}` : newText
        }
        const count = current.split(oldText).length - 1
        if (count === 0) {
          return { error: "`old_text` n'apparaît pas dans SOLERA.md. Relis la version courante avec read_instructions : elle a pu changer depuis le début de la session." }
        }
        if (count > 1 && args?.replace_all !== true) {
          return { error: `\`old_text\` apparaît ${count} fois. Donne plus de contexte pour n'en désigner qu'une, ou passe \`replace_all: true\`.` }
        }
        return args?.replace_all === true ? current.split(oldText).join(newText) : current.replace(oldText, () => newText)
      }
    }

    const result = saveInstructions(target.projectId, transform, target.fixMode)
    if (result.error) return { ...text(result.error), isError: true }
    return text(
      `SOLERA.md mis à jour (${scopeLabel(target.scope)}, ${result.content.length} caractères). Vaut pour les sessions qui démarrent ensuite, quel que soit leur CLI (OpenCode dès son prochain message) ; l'utilisateur voit la modification dans Solera.`,
    )
  }

  return { ...text(`Outil inconnu : ${name}`), isError: true }
}

log(
  `prêt, ${GLOBAL ? `mode global, compte=${USER.username}${ALLOWED_PROJECTS.length ? `, ${ALLOWED_PROJECTS.length} projet(s) permis` : ''}` : PROJECT_ID ? `projet=${PROJECT_ID}` : 'fil libre'}, ${TOOLS.filter(offered).length} outils${MEMORY_DIR ? '' : ', mémoire refusée'}${FILING ? ', rangement accordé' : ''}${CARD_FILING ? ', rangement de carte accordé' : ''}${DECISIONS ? ', décisions accordées' : ''}${PROPOSE_CARDS ? '' : ', brouillons de cartes refusés'}${DESIGN_SYSTEM_STATE ? ', design system lié' : ''}`,
)

/** La file des appels du mode global, voir `tools/call`. */
let calls = Promise.resolve()

createInterface({ input: process.stdin }).on('line', async (line) => {
  if (!line.trim()) return

  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    log('ligne illisible, ignorée')
    return
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        // La version demandée par le client : le CLI décide, pas nous.
        protocolVersion: msg.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'solera', version: '1' },
      },
    })
    return
  }

  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS.filter(offered) } })
    return
  }

  if (msg.method === 'tools/call') {
    const run = async () => {
      const name = msg.params?.name
      const args = msg.params?.arguments ?? {}
      try {
        if (GLOBAL) {
          // Un outil hors du catalogue global n'a pas de projet à recevoir : le refuser
          // ici plutôt que de le laisser lire le projet d'un appel précédent.
          if (!TOOLS.some((tool) => tool.name === name && offered(tool))) {
            return { ...text(`Outil inconnu : ${name}`), isError: true }
          }
          const refusal = selectProject(name, args)
          if (refusal) return refusal
        }
        return await callTool(name, args)
      } catch (err) {
        // Rendu en résultat d'outil et non en erreur JSON-RPC : le modèle peut corriger
        // sa requête, là où une erreur de protocole ne lui apprend rien.
        log(`échec de ${name} : ${err.message}`)
        return { ...text(`La recherche a échoué : ${err.message}`), isError: true }
      }
    }
    // En mode global, un par un : le projet est un état du process, et deux appels
    // entrelacés sur des projets différents écriraient chacun dans celui de l'autre.
    const result = GLOBAL ? await (calls = calls.then(run, run)) : await run()
    send({ jsonrpc: '2.0', id: msg.id, result })
    return
  }

  if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }

  // Les notifications n'ont pas d'id et n'attendent pas de réponse.
  if (msg.id === undefined) return

  send({
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `méthode inconnue : ${msg.method}` },
  })
})
