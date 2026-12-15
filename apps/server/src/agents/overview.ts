import { and, count, desc, eq, gt, isNull, ne, notInArray, or, sql } from 'drizzle-orm'
import { cardIssues, cardReviews, cards, conversations, projectImages, projects, worktrees, type Db } from '@solera/db'
import { sessionReference } from '@solera/protocol'
import { parentBranchOf } from '../cards/parent-branch.js'
import { ago } from '../text.js'

/**
 * Ce qui se passe sur le projet, injecté au démarrage d'une session.
 *
 * Un CLI arrive sans rien savoir de ce que les autres ont fait, et rien ne le pousse à
 * aller le demander : les outils du serveur MCP répondent quand on les interroge, encore
 * faut-il y penser. Cet aperçu est le seul élément qui arrive sans initiative de l'agent,
 * et c'est ce qui le justifie malgré son coût en jetons.
 *
 * Calculé et non stocké. Une note écrite quelque part et jamais relue vieillit et finit
 * par tromper avec l'autorité d'une note ; recalculer à chaque démarrage coûte une
 * requête et ne peut pas mentir. Les consignes durables ont leur place à part, dans
 * SOLERA.md (`instructions/store.ts`), que l'utilisateur relit et taille lui-même.
 *
 * Le projet entier et non le seul worktree, contrairement à `list_sessions` avec `file` : ici on
 * cherche à savoir quels chantiers sont ouverts, et un chantier sur une autre branche
 * en est un. Le worktree est dit ligne par ligne, pour que l'agent fasse la part des
 * choses lui-même.
 */

/** Au-delà, l'aperçu pèse plus qu'il n'oriente. */
const MAX_SESSIONS = 6

/**
 * Fenêtre des sessions dites « récentes ».
 *
 * Trois jours plutôt qu'une journée : un chantier ouvert vendredi est toujours le
 * chantier en cours le lundi, et l'ignorer ferait repartir de zéro sur un sujet déjà
 * traité. Les sessions qui travaillent en ce moment sortent de toute façon, quelle que
 * soit leur ancienneté.
 */
const RECENT_MS = 3 * 24 * 60 * 60 * 1000

interface OverviewInput {
  projectId: string
  conversationId: string
  /** L'agent a-t-il les outils du serveur MCP de Solera sous la main. */
  soleraMcp: boolean
  /**
   * La famille `cardFiling` est-elle accordée, c'est-à-dire `write_cards` capable de
   * déposer une demande.
   *
   * Change une phrase et une seule, celle du briefing de carte. Les gestes du socle sur
   * sa carte (`write_cards` sur la sienne) y sont dits dans
   * les deux cas ; sans la portée, les verdicts et les champs d'une personne « se posent
   * dans l'interface et jamais par toi » ; avec elle, l'agent peut en *proposer* le
   * changement, et celui de toute autre carte. Lui dire le contraire de ce que son catalogue d'outils
   * lui montre est la pire des deux erreurs.
   */
  cardFiling: boolean
  /**
   * Le dossier des prototypes du projet sur son design system, null sans DS lié. Le
   * rappel du DS y ajoute alors la manière de prototyper (carte #63).
   */
  prototypesDir?: string | null
}

interface Row {
  id: string
  title: string
  agent: string
  status: string
  background: number
  loops: number
  createdAt: number
  updatedAt: number
  tokens: number
  worktree: string | null
}

/** Taille du chantier, arrondie : ce qui compte est l'ordre de grandeur. */
function size(tokens: number): string {
  if (tokens < 1000) return 'quelques échanges'
  return `~${Math.round(tokens / 1000)} k jetons`
}

function describe(row: Row, now: number): string {
  const working = row.status === 'running' || row.background > 0 || row.loops > 0
  const state = working
    ? row.status === 'running'
      ? 'en cours'
      : `travail de fond en cours`
    : row.status === 'awaiting_input'
      ? 'attend une réponse'
      : row.status === 'interrupted'
        ? 'interrompue'
        : 'terminée'

  const where = row.worktree ? `worktree ${row.worktree}` : 'racine du projet'
  return `- ${row.title} | ${sessionReference(row.id)}\n  ${row.agent}, ${state}, ${where}, ${size(row.tokens)}, ouverte ${ago(row.createdAt, now)}, dernier échange ${ago(row.updatedAt, now)}`
}

/**
 * La carte que cette session traite, et ce qui l'a précédée dessus.
 *
 * C'est la partie de l'aperçu qui parle du travail demandé plutôt que de son voisinage,
 * et la seule qui manquait vraiment : un agent qui reprend un chantier à la quatrième
 * session repartait de zéro sans savoir qu'il y en avait eu trois.
 */
function cardBriefing(db: Db, input: OverviewInput): string | null {
  const card = db
    .select({
      number: cards.number,
      title: cards.title,
      column: cards.column,
      id: cards.id,
      toClarifySince: cards.toClarifySince,
      issueUrl: cardIssues.url,
    })
    .from(cards)
    .innerJoin(conversations, eq(conversations.cardId, cards.id))
    .leftJoin(cardIssues, eq(cardIssues.cardId, cards.id))
    .where(eq(conversations.id, input.conversationId))
    .get()
  if (!card) return null

  const [before] = db
    .select({ total: count() })
    .from(conversations)
    .where(and(eq(conversations.cardId, card.id), ne(conversations.id, input.conversationId)))
    .all()

  const previous = before?.total ?? 0
  const [steps] = db
    .select({ total: count() })
    .from(cards)
    .where(and(eq(cards.parentId, card.id), notInArray(cards.column, ['done', 'abandoned'])))
    .all()
  const openSteps = steps?.total ?? 0
  const clarifying = card.column === 'todo' && card.toClarifySince !== null
  const lines = [
    `Cette session traite la carte #${card.number} « ${card.title} », ${clarifying ? 'à préciser' : COLUMN_WORDS[card.column]}.`,
  ]

  if (card.issueUrl) {
    lines.push(`Elle vient de l'issue ${card.issueUrl} : sa discussion s'y lit, et un commentaire neuf t'y sera remis tant que tu travailles.`)
  }

  if (previous > 0) {
    lines.push(
      `${previous} autre(s) session(s) ont déjà travaillé dessus : ce n'est pas un sujet neuf.`,
    )
  }

  if (input.soleraMcp) {
    lines.push(
      `\`read_card\` avec le numéro ${card.number} rend sa description entière, les chemins locaux de ses pièces jointes à consulter avec tes outils de lecture, les notes des sessions précédentes et les cartes qui la citent ; \`write_cards\` (\`type: "note"\`) laisse à la suivante ce qu'elle ne pourra pas redécouvrir seule, et c'est à faire avant de terminer. ${
        OWN_CARD_GESTURES
      } ${
        input.cardFiling
          ? "Terminé, abandonné, l'échéance, la parente ou les blocages d'une carte, et les autres cartes, se proposent aussi avec `write_cards` (`type: \"update\"`), en disant pourquoi (`reason`) : ce n'est qu'une demande, et c'est un clic qui tranche."
          : "Terminé, abandonné, l'échéance, la parente et les blocages, eux, se posent dans l'interface et jamais par toi."
      }`,
    )
    const open = openSteps > 0 ? ` Elle a ${openSteps} étape(s) ouverte(s), ses cartes enfants.` : ''
    if (clarifying) {
      lines.push(`Elle est « à préciser » : une session précédente a posé des questions, dans ses notes. Suis le skill \`work-on-card\` (reprise d'une carte à préciser) avant d'écrire du code.${open}`)
    } else if (OPEN_COLUMNS.has(card.column)) {
      lines.push(`Avant d'écrire du code, suis le skill \`work-on-card\` : juger si la carte suffit, répartir ses étapes.${open}`)
    }
  }

  return lines.join(' ')
}

/**
 * Le découpage en cartes (#70) : la conversation n'est pas venue écrire du code, mais
 * transformer une dictée en un brouillon de cartes que la personne validera.
 *
 * Dit à chaque démarrage, et pas seulement au premier message : la personne dicte en
 * vrac, parfois en plusieurs fois, et une reprise doit savoir qu'elle est toujours en
 * train de découper. Le constat de départ de la carte, c'est qu'elle ajoutait beaucoup de
 * contexte « par peur de ne pas être comprise » : la consigne de lire le board et le
 * code avant de questionner est ce qui doit la dispenser de tout dire.
 */
function splitBriefing(db: Db, input: OverviewInput): string | null {
  if (!input.soleraMcp) return null
  const row = db
    .select({ purpose: conversations.purpose, splitCardId: conversations.splitCardId })
    .from(conversations)
    .where(eq(conversations.id, input.conversationId))
    .get()
  if (row?.purpose !== 'split') return null

  const start = row.splitCardId
    ? db
        .select({ number: cards.number, title: cards.title, parentId: cards.parentId })
        .from(cards)
        .where(eq(cards.id, row.splitCardId))
        .get()
    : undefined
  // Une carte de premier niveau se prépare avec le skill ; une enfant se découpe en sous-cartes.
  if (start && start.parentId === null) return refineBriefing(db, input.projectId, start)
  return [
    `Cette session sert à **découper un chantier en cartes**, pas à écrire du code : suis le skill \`split-into-cards\`.${
      start
        ? ` Le découpage part de la carte #${start.number} « ${start.title} » : lis-la avec \`read_card\`, et les cartes du brouillon seront ses enfants.`
        : ''
    }`,
    "Le brouillon se dépose avec `write_cards` (`type: \"draft\"`), jamais en créant les cartes : c'est le clic « Créer » de l'utilisateur qui les crée.",
  ].join('\n')
}

/**
 * La préparation d'une carte (#184, #453) : le découpage d'une carte de premier niveau,
 * ouvert depuis sa page. La méthode est celle du skill `prepare-card`, que le premier
 * message invoque ; cette consigne la nomme à chaque démarrage, parce qu'une reprise ne
 * relit pas le premier message, et n'en garde que les deux écarts ci-dessous.
 *
 * Deux écarts avec le découpage ordinaire : les questions passent par l'outil de question
 * du CLI, pour devenir des demandes que la page montre et auxquelles on répond sur place,
 * au lieu d'un texte qui finit le tour ; et la parente du brouillon est toujours la carte.
 */
function refineBriefing(
  db: Db,
  projectId: string,
  card: { number: number; title: string },
): string {
  const cap = db.select({ cap: projects.cap }).from(projects).where(eq(projects.id, projectId)).get()?.cap
  return [
    `Cette session **prépare la carte #${card.number} « ${card.title} »** jusqu'à ses étapes, sans écrire de code : suis le skill \`prepare-card\`, à chaque reprise. La page de la carte suit son état, ses questions et son brouillon.`,
    cap ? `Cap du projet, la direction que le découpage doit servir : « ${cap} »` : null,
    `Tes questions passent par l'outil de question de ton CLI, et le découpage se dépose avec \`write_cards\` (\`type: "draft"\`) et \`parent: ${card.number}\`, jamais en créant les cartes : c'est le clic de l'utilisateur qui crée.`,
  ]
    .filter((line) => line !== null)
    .join('\n')
}

/**
 * Comment le travail d'une carte se livre (#68) : par une PR, relue par une session que
 * Solera lance, jamais fusionnée par la session qui l'a écrite.
 *
 * À part de `cardBriefing`, et pour les seules sessions auteures : la relectrice reçoit
 * sa propre mission, et lui dire d'ouvrir une PR la ferait livrer la revue elle-même.
 */
function deliveryBriefing(db: Db, input: OverviewInput): string | null {
  if (!input.soleraMcp) return null
  const card = db
    .select({ id: cards.id, parentId: cards.parentId })
    .from(cards)
    .innerJoin(conversations, eq(conversations.cardId, cards.id))
    .where(eq(conversations.id, input.conversationId))
    .get()
  if (!card) return null
  const parent = card.parentId
    ? db
        .select({ number: cards.number, title: cards.title, branch: cards.branch })
        .from(cards)
        .where(eq(cards.id, card.parentId))
        .get()
    : undefined
  const reviewing = db
    .select({ id: cardReviews.id })
    .from(cardReviews)
    .where(eq(cardReviews.reviewerConversationId, input.conversationId))
    .get()
  if (reviewing) {
    return "Tu es la revue d'une PR de cette carte, pas son auteure : tu relis dans son arbre sans y écrire, et tu rends ton verdict avec `submit_review`. N'ouvre pas de PR et ne fusionne rien."
  }
  // La branche d'une parente est poussée par Solera avant que la PR n'en ait besoin
  // (`cards/parent-branch.ts`) : son nom suffit ici. Le « comment » (outils du serveur,
  // repli git/gh, demande à l'utilisateur) est dans le skill `delivery` (#767), que le
  // projet remplace par ses consignes : la consigne ne dit que le but et la cible.
  const target = parent
    ? `vers \`${parentBranchOf(parent)}\`, la branche de la carte parente #${parent.number}`
    : 'vers la branche par défaut du dépôt'
  const end = parent
    ? 'Au vert, Solera la fusionne lui-même dans la branche de la parente et termine la carte : ne fusionne jamais la PR toi-même.'
    : 'Ne fusionne jamais la PR toi-même.'
  // La clôture (#69) passe par la famille `cardFiling` : sans elle, l'agent n'a pas l'outil.
  const close = input.cardFiling
    ? " Une fois la PR fusionnée et le résultat vérifié, propose de clore la carte avec `write_cards` (`type: 'update'`) et `close: true`, en disant ce que tu as vérifié : le clic archive ses sessions, la tienne comprise, et retire ton worktree."
    : ''
  return `Si tu livres du code pour cette carte, livre-le par une PR ${target}, relue avant fusion : suis le skill \`delivery\` (les consignes du projet, si elles décrivent un autre flow, priment). Si ce skill n'est pas installé : les outils du serveur (\`push_branch\`, \`open_pr\`, \`request_review\` avec le numéro de la PR), puis \`git\` et \`gh\` quand l'outil échoue, puis demande le geste à l'utilisateur. ${end}${close}`
}

/** Ce qu'un agent fait seul sur sa carte (#66), dit dans les deux cas du briefing. */
const OWN_CARD_GESTURES =
  "Tu ranges toi-même ta carte avec `write_cards` (`type: 'update'`), qui l'applique sans demander : `column` « à préciser » quand tu attends des réponses, « en cours » quand tu travailles, « à vérifier » quand ton travail attend une relecture. Si le cahier des charges change en route, complète sa description (`append_description`), sans réécrire ce qui précède. Une étape de ta carte est une carte enfant (`write_cards`, `type: 'create'` avec `parent`), pas une case de sa description."

/** Les colonnes où le travail n'est pas encore cadré, et où la clarification se dit. */
const OPEN_COLUMNS = new Set(['todo', 'in_progress'])

/** Les colonnes en toutes lettres : les valeurs stockées sont des identifiants. */
const COLUMN_WORDS: Record<string, string> = {
  todo: 'à faire',
  in_progress: 'en cours',
  review: 'à vérifier',
  done: 'marquée terminée',
  abandoned: 'marquée abandonnée',
}

/**
 * Le rappel de l'image du projet, tant qu'elle manque ou n'est que provisoire.
 *
 * L'image est ce qui fait reconnaître un projet dans la navigation, et personne ne pense
 * à en mettre une : l'agent, lui, a le dépôt sous les yeux et sait y trouver un logo.
 * Deux temps, parce qu'un projet qui démarre n'a souvent pas encore de logo : l'agent en
 * pose alors une d'attente, déclarée provisoire, et c'est ce drapeau qui garde le rappel
 * en vie jusqu'à ce qu'un vrai logo la remplace. Une image définitive ne fait plus rien
 * dire, pas plus qu'un agent sans l'outil pour agir.
 */
/**
 * Le rappel du design system lié, quand le projet en a un.
 *
 * Les outils seuls ne suffisent pas : un modèle qui sait écrire un bouton en écrit un
 * sans penser à demander s'il en existe déjà, et ce réflexe varie d'un modèle à
 * l'autre. C'est ce rappel qui le tient, par le même canal pour les trois CLI. Il suit
 * la condition des outils : sans le serveur MCP, il nommerait des outils absents.
 */
function designSystemReminder(db: Db, input: OverviewInput): string | null {
  if (!input.soleraMcp) return null

  const path = db
    .select({ path: projects.designSystemPath })
    .from(projects)
    .where(eq(projects.id, input.projectId))
    .get()?.path
  if (!path) return null

  const consult = `Ce projet est lié à un design system (\`${path}\`). Avant de créer ou de styler un composant d'interface, consulte-le : \`list_components\` pour ce qu'il contient, \`read_component\` pour les props et les exemples d'un composant, et pour ses pages de règles. Réutilise et compose ses composants plutôt que d'en écrire un nouveau ou d'en recopier le style.`
  if (!input.prototypesDir) {
    return `${consult} S'il manque vraiment une brique, construis-la avec ses composants et ses jetons, sans valeur en dur, et signale-le à l'utilisateur.`
  }
  return [
    consult,
    `Pour prototyper un écran ou un composant, écris une story du DS dans \`${input.prototypesDir}\`, hors de tout dépôt, et jamais dans le projet ni dans le DS : un fichier \`<Nom>.stories.tsx\` en CSF 3, sans \`title\`, qui importe les composants par les lignes que donne \`list_components\`. Le Storybook du DS le compile ; ses thèmes, ses décorateurs et ses jetons s'appliquent d'eux-mêmes. Puis appelle \`show_prototype\` avec le chemin du fichier : l'aperçu s'ouvre dans la vue Web de l'utilisateur, et se met à jour à chaque modification.`,
    `Quand le DS n'a pas le composant, dans cet ordre : 1. compose ceux qui existent, car il manque souvent un assemblage et non une brique ; 2. sinon, crée-le dans ce même dossier avec les jetons et les primitives du DS seulement, sans aucune valeur en dur, et donne à sa story le tag \`candidate\` (\`tags: ['candidate']\`) ; 3. dis-le à l'utilisateur : c'est lui qui décide s'il entre dans le DS.`,
  ].join('\n\n')
}

function imageReminder(db: Db, input: OverviewInput): string | null {
  if (!input.soleraMcp) return null

  const image = db
    .select({ provisional: projectImages.provisional })
    .from(projectImages)
    .where(eq(projectImages.projectId, input.projectId))
    .get()

  if (!image) {
    return "Ce projet n'a pas d'image dans Solera, alors que c'est elle qui permet à l'utilisateur de le reconnaître d'un coup d'œil parmi les autres. Sans détourner le travail demandé, par exemple une fois qu'il est fini, donne-lui en une avec `set_project_image`. Cherche d'abord un logo ou une icône dans le dépôt : favicon, `logo.*`, `icon.*`, dossiers `public`, `assets` ou `static`, image en tête du README. S'il n'y en a pas, dessine un SVG simple qui évoque le projet, ou génère une image si tu as un outil pour ça, et pose-la avec `provisional: true` : les sessions suivantes sauront qu'elle attend un vrai logo."
  }

  if (image.provisional) {
    return "L'image de ce projet dans Solera est provisoire : elle a été posée faute de logo. Dès que le projet en a un vrai, et en particulier si c'est toi qui le crées ou l'ajoutes, remplace-la avec `set_project_image`."
  }

  return null
}

/**
 * Null quand il n'y a rien à dire, et c'est important : un aperçu vide répété à chaque
 * démarrage apprend au modèle à ne plus le lire, et le jour où il porte quelque chose
 * il passe inaperçu.
 */
export function projectOverview(db: Db, input: OverviewInput): string | null {
  const now = Date.now()
  // La carte d'abord, puis l'image : ce qui est demandé passe avant ce qui est suggéré.
  const briefing = [
    cardBriefing(db, input),
    splitBriefing(db, input),
    deliveryBriefing(db, input),
    designSystemReminder(db, input),
    imageReminder(db, input),
  ]
    .filter((part) => part !== null)
    .join('\n\n') || null

  const rows = db
    .select({
      id: conversations.id,
      title: conversations.title,
      agent: conversations.agent,
      status: conversations.status,
      background: conversations.backgroundCount,
      loops: conversations.loopCount,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
      tokens: sql<number>`${conversations.inputTokens} + ${conversations.outputTokens}`,
      worktree: worktrees.name,
    })
    .from(conversations)
    .leftJoin(worktrees, eq(worktrees.id, conversations.worktreeId))
    .where(
      and(
        eq(conversations.projectId, input.projectId),
        ne(conversations.id, input.conversationId),
        isNull(conversations.archivedAt),
        or(
          eq(conversations.status, 'running'),
          gt(conversations.backgroundCount, 0),
          gt(conversations.loopCount, 0),
          gt(conversations.updatedAt, now - RECENT_MS),
        ),
      ),
    )
    .orderBy(desc(conversations.updatedAt))
    .limit(MAX_SESSIONS)
    .all() as Row[]

  // La carte parle même quand le projet est calme : elle dit ce qui est demandé, ce que
  // le voisinage ne dit pas.
  if (rows.length === 0) return briefing

  const working = rows.filter(
    (row) => row.status === 'running' || row.background > 0 || row.loops > 0,
  )

  const parts = briefing ? [briefing] : []
  parts.push(
    `Autres sessions Solera sur ce projet, ${working.length > 0 ? `dont ${working.length} en cours` : 'aucune en cours'} :`,
    rows.map((row) => describe(row, now)).join('\n'),
  )

  if (working.length > 0) {
    parts.push(
      "Une session en cours travaille peut-être dans le même arbre : avant de défaire une modification que tu n'as pas faite, regarde d'où elle vient.",
    )
  }

  if (input.soleraMcp) {
    parts.push(
      'Les outils du serveur `solera` donnent la suite : `search_history` et `read_conversation` pour ce qui a été décidé avant, `list_sessions` pour ce que les autres font en ce moment (avec `file`, qui a modifié un fichier ; avec `worktrees`, les arbres du projet), `send_session_message` pour prévenir l\'une d\'elles ou lui poser une question quand ça ne peut pas attendre l\'utilisateur, et avec `to: "all"` toutes celles qui travaillent avant un geste qui les touche, `notify_when_done` pour être relancé quand elle aura fini plutôt que de la surveiller, `list_cards` et `read_card` pour le travail que ce projet s\'est donné, `write_cards` pour y noter ce qui sort de ton sujet, `start_session` pour confier un travail à une nouvelle session quand l\'utilisateur le demande ou qu\'une étape de ta carte le mérite, `create_worktree` pour travailler dans un arbre à l\'écart des autres plutôt que par `git worktree add`, que Solera ne verrait pas, `manage_actions` pour les boutons du projet qui lancent d\'un clic un serveur, des tests ou un script, et pour planifier un travail récurrent ou différé qui survit à cette session (`run_action` lance un bouton).',
    )
    parts.push(
      "Pour citer une de ces sessions, dans ta réponse comme dans un message, écris `session:<id>` : l'interface en fait un lien qui porte son titre, et `read_conversation` accepte cette forme. La citer ne prévient pas son agent.",
    )
  }

  return parts.join('\n\n')
}
