import { join, relative, resolve } from 'node:path'
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { cards, conversations, projectImages, projects, users, writeTransaction } from '@solera/db'
import {
  autonomousEnvironment,
  createProjectBodySchema,
  MAX_PROJECT_IMAGE_BYTES,
  EMPTY_CONFIG_LAYER,
  isConfined,
  layerWithFullConfig,
  DEVCONTAINER_ENVIRONMENT,
  MACHINE_WORKSPACE_ENVIRONMENT,
  MACHINE_ENVIRONMENT,
  patchConfigLayer,
  sameEnvironment,
  resolveAgentConfig,
  parseRemoteUrl,
  putProjectDevcontainerBodySchema,
  trustProjectDevcontainerBodySchema,
  type DevcontainerTrustDto,
  readProjectLayer,
  reorderProjectsBodySchema,
  serializeProjectLayer,
  startCloneBodySchema,
  updateProjectBodySchema,
  type CloneJobDto,
  type ProjectDevcontainerDto,
  type ProjectDto,
  type ForwardedPortDto,
  type ProjectEnvironmentsDto,
  type ProjectPrototypesDto,
  type FileMatchListDto,
} from '@solera/protocol'
import { listsChanged, ServerBus } from '../../events/server-bus.js'
import type { AttachmentStore } from '../../attachments/store.js'
import type { TerminalManager } from '../../terminals/terminal-manager.js'
import type { CloneJobs } from '../../clone-jobs.js'
import { searchFiles } from '../../files.js'
import { credentialEnv, credentialHelperCommand } from '../../git-credential/helper.js'
import { listBranches, readGitStatus } from '../../git.js'
import { dropConversation } from '../../search/search-index.js'
import type { AppContext } from '../context.js'
import { badRequest, forbidden, HttpError, notFound } from '../errors.js'
import { requireUser } from '../require-user.js'
import { projectCwd } from '../../workspace.js'
import { readUserSettings, writeProjectsDir } from '../../settings/user-settings.js'
import type { AgentRegistry } from '../../agents/registry.js'
import { refreshConversationConfigs } from '../../conversations/config-inheritance.js'
import { visibilityFilter } from '../../projects/scope.js'
import {
  projectImageDto,
  readProjectImage,
  sniffProjectImage,
  writeProjectImage,
} from '../../projects/image.js'
import { SkillLibrary } from '../../skill-library/store.js'
import { assertFreeDestination, assertUsableWorkspace, createProject, insertProject } from '../../projects/create.js'
import { assertDesignSystemDir } from '../../design-system/path.js'
import { Environments, environmentColumns, environmentOf } from '../../environments/environments.js'
import { isReservedVariable } from '../../environments/confined/plan.js'
import { managedDevcontainers } from '../../environments/devcontainer/containers.js'
import { defaultDevcontainerJson, InvalidDevcontainerError } from '../../environments/devcontainer/managed.js'
import { devcontainerConfigOf } from '../../environments/devcontainer/tools.js'
import { devcontainerTrust } from '../../environments/devcontainer/trust.js'
import { listCandidates, prototypesOfDesignSystem } from '../../design-system/storybooks.js'

export function registerProjectRoutes(
  app: FastifyInstance,
  ctx: AppContext,
  attachments: AttachmentStore,
  cloneJobs: CloneJobs,
  terminals: TerminalManager,
  /** Comme pour les réglages du compte : absent, les fils recalculent à leur lancement. */
  registry?: Pick<AgentRegistry, 'adapter'>,
  /** Celui des sessions ; un neuf suffit aux tests, l'hôte n'ayant pas d'état. */
  environments: Environments = new Environments(ctx.db),
  /** Celui des sessions, que le hub écoute ; un neuf suffit aux tests. */
  bus: Pick<ServerBus, 'emit'> = new ServerBus(),
): void {
  const loadVisibleProject = async (projectId: string, userId: string) => {
    const row = (
      await ctx.db
        .select()
        .from(projects)
        .where(and(eq(projects.id, projectId), visibilityFilter(userId)))
        .limit(1)
    )[0]
    if (!row) throw notFound('project_not_found', 'Project not found.')
    return row
  }

  app.get('/api/projects', async (request) => {
    const user = requireUser(request)
    const includeArchived = (request.query as { archived?: string }).archived === '1'

    const rows = await ctx.db
      .select({
        project: projects,
        ownerName: users.displayName,
        conversationCount: count(conversations.id),
        // Sa date et son statut seulement : le blob ne sort que par sa propre route.
        imageUpdatedAt: projectImages.updatedAt,
        imageProvisional: projectImages.provisional,
      })
      .from(projects)
      .innerJoin(users, eq(users.id, projects.ownerId))
      .leftJoin(projectImages, eq(projectImages.projectId, projects.id))
      .leftJoin(
        conversations,
        and(eq(conversations.projectId, projects.id), isNull(conversations.archivedAt)),
      )
      .where(
        includeArchived
          ? visibilityFilter(user.id)
          : and(visibilityFilter(user.id), isNull(projects.archivedAt)),
      )
      .groupBy(projects.id)
      // Le nom départage les positions égales : tant que rien n'a été déplacé, tous
      // les projets sont à zéro et la liste garde son ordre alphabétique d'origine.
      .orderBy(asc(projects.position), sql`${projects.name} collate nocase`)

    // Les statuts git sont lus en parallèle : un dépôt lent ne doit pas sérialiser la liste.
    return Promise.all(
      rows.map(async ({ project, ownerName, conversationCount, ...row }): Promise<ProjectDto> => {
        return {
          id: project.id,
          name: project.name,
          image: projectImageDto(
            project.id,
            row.imageUpdatedAt === null
              ? null
              : { updatedAt: row.imageUpdatedAt, provisional: row.imageProvisional ?? false },
          ),
          workspacePath: project.workspacePath,
          ownerId: project.ownerId,
          ownerName,
          visibility: project.visibility,
          color: project.color,
          isOwner: project.ownerId === user.id,
          position: project.position,
          archivedAt: project.archivedAt,
          createdAt: project.createdAt,
          conversationCount,
          configLayer: readProjectLayer(project.defaultConfig),
          instructionsMode: project.instructionsMode,
          designSystemPath: project.designSystemPath,
          cap: project.cap,
          turnCheckpoints: project.turnCheckpoints,
          activeTerminals: terminals.aliveCount(project.id),
          git: await readGitStatus(project.workspacePath),
        }
      }),
    )
  })

  app.post('/api/projects', { onResponse: listsChanged(bus) }, async (request, reply) => {
    const user = requireUser(request)
    const body = createProjectBodySchema.parse(request.body)
    const row = await createProject(ctx, user.id, body)
    // Le parent d'un projet parti de zéro devient la proposition de la prochaine
    // création : c'est là que cette personne range ses projets.
    if ('parentDir' in body) writeProjectsDir(ctx.db, user.id, resolve(body.parentDir))

    const dto: ProjectDto = {
      ...row,
      image: null,
      ownerName: user.displayName,
      isOwner: true,
      conversationCount: 0,
      configLayer: EMPTY_CONFIG_LAYER,
      activeTerminals: 0,
      git: await readGitStatus(row.workspacePath),
    }
    return reply.status(201).send(dto)
  })

  /**
   * Lance un clone et rend son identifiant de suivi.
   *
   * Le projet n'est créé qu'à la réussite : une ligne pointant sur un dossier à demi
   * cloné n'aurait rien à offrir, et il faudrait la supprimer à la main.
   *
   * 202 et non 201 : un gros dépôt met plusieurs minutes, bien au-delà de ce qu'une
   * requête HTTP peut tenir ouvert.
   */
  app.post('/api/projects/clone', async (request, reply): Promise<CloneJobDto> => {
    const user = requireUser(request)
    const body = startCloneBodySchema.parse(request.body)

    const remote = parseRemoteUrl(body.url)
    if (!remote) {
      throw badRequest(
        'clone_url_invalid',
        'Expected a repository URL such as https://github.com/owner/repo.git.',
      )
    }
    const destination = await assertFreeDestination(body.parentDir, body.directory)
    // Même mémoire que pour un projet créé de zéro : le dossier où l'on range.
    writeProjectsDir(ctx.db, user.id, resolve(body.parentDir))

    const job = cloneJobs.start({
      ownerId: user.id,
      // La forme normalisée, pas la saisie : git échouerait sur la requête d'une adresse
      // copiée depuis un navigateur.
      url: remote.url,
      destination,
      env: credentialEnv(ctx.config.paths, user.id),
      helper: credentialHelperCommand(ctx.config.paths, user.id),
      createProject: async () => {
        const row = await insertProject(ctx, user.id, {
          name: body.name,
          workspacePath: destination,
          visibility: body.visibility,
          color: body.color,
          instructionsMode: body.instructionsMode,
        })
        return row.id
      },
    })

    return reply.status(202).send(job)
  })

  /**
   * État d'un clone, interrogé par le client jusqu'à ce qu'il aboutisse.
   *
   * Les états ne survivent pas au redémarrage du serveur, qui aurait de toute façon tué
   * le process git : un identifiant inconnu vaut donc « clone perdu ».
   */
  app.get('/api/projects/clone/:id', async (request): Promise<CloneJobDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }

    const job = cloneJobs.get(id, user.id)
    if (!job) throw notFound('clone_not_found', 'Unknown or expired clone.')
    return job
  })

  /**
   * Ordre manuel des projets. Le client envoie la liste complète telle qu'elle
   * s'affiche : réécrire les positions en bloc évite les trous et les égalités qu'un
   * déplacement unitaire finirait par produire.
   *
   * La position vit sur le projet, comme celle des conversations : deux comptes qui
   * voient un même projet partagé partagent aussi son rang.
   */
  app.post('/api/projects/order', { onResponse: listsChanged(bus) }, async (request) => {
    const user = requireUser(request)
    const body = reorderProjectsBodySchema.parse(request.body)

    const visible = new Set(
      ctx.db
        .select({ id: projects.id })
        .from(projects)
        .where(visibilityFilter(user.id))
        .all()
        .map((row) => row.id),
    )
    // Un projet invisible dans la liste reclasserait quelque chose que l'utilisateur
    // n'a pas le droit de voir : on refuse l'ensemble plutôt qu'un ordre partiel.
    const intruder = body.ids.find((id) => !visible.has(id))
    if (intruder) throw notFound('project_not_found', 'Project not found.')

    writeTransaction(ctx.db, (tx) => {
      body.ids.forEach((id, index) => {
        tx.update(projects).set({ position: index }).where(eq(projects.id, id)).run()
      })
    })

    return { ok: true }
  })

  app.patch('/api/projects/:id', { onResponse: listsChanged(bus) }, async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const body = updateProjectBodySchema.parse(request.body)

    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_edit_forbidden', 'Only the owner can modify this project.')
    }

    const patch: Partial<typeof projects.$inferInsert> = {}
    if (body.name !== undefined) patch.name = body.name
    if (body.workspacePath !== undefined) {
      // Les runners déjà lancés gardent leur cwd jusqu'à leur prochain démarrage :
      // le répertoire de travail d'un CLI est fixé au lancement.
      patch.workspacePath = await assertUsableWorkspace(body.workspacePath)
    }
    if (body.visibility !== undefined) patch.visibility = body.visibility
    if (body.color !== undefined) patch.color = body.color
    // Le niveau du projet, relu puis réécrit : un écran n'en change que quelques champs,
    // et deux onglets ouverts ne doivent pas s'écraser l'un l'autre (#120).
    if (body.configLayer !== undefined) {
      const changes = Array.isArray(body.configLayer) ? body.configLayer : [body.configLayer]
      patch.defaultConfig = serializeProjectLayer(changes.reduce(patchConfigLayer, readProjectLayer(project.defaultConfig)))
    } else if (body.defaultConfig !== undefined) {
      // Le chemin des clients d'avant : une configuration entière, ou `null` pour ne plus
      // rien régler pour ce CLI. Seuls ses écarts au compte de l'appelant sont retenus.
      const { agent, config } = body.defaultConfig
      const current = readProjectLayer(project.defaultConfig)
      patch.defaultConfig = serializeProjectLayer(
        config === null
          ? { ...current, [agent]: {} }
          : layerWithFullConfig(current, config, resolveAgentConfig(agent, [readUserSettings(ctx.db, user.id).agentLayer])),
      )
    }
    if (body.designSystemPath !== undefined) {
      patch.designSystemPath =
        body.designSystemPath === null ? null : await assertDesignSystemDir(body.designSystemPath)
    }
    if (body.archived !== undefined) patch.archivedAt = body.archived ? Date.now() : null
    if (body.turnCheckpoints !== undefined) patch.turnCheckpoints = body.turnCheckpoints
    if (body.environment !== undefined) {
      // Refusé avant d'être enregistré : un défaut que ce serveur ne sait pas lancer
      // ferait échouer chaque session ouverte ensuite.
      await environments.assertAvailable(id, body.environment)
      Object.assign(patch, environmentColumns(body.environment))
    }

    if (body.cap !== undefined) patch.cap = body.cap
    if (body.autonomousConfined !== undefined) {
      // Comme l'environnement du projet : un réglage que ce serveur ne sait pas tenir
      // ferait refuser chaque tâche et chaque jalon lancés ensuite.
      // Jugé sur l'environnement que porte la même requête, s'il y en a un : les réglages
      // du projet envoient les deux ensemble.
      if (body.autonomousConfined) {
        const project = body.environment ?? environments.ofProject(id)
        await environments.assertAvailable(id, autonomousEnvironment(project, true, null))
      }
      patch.autonomousConfined = body.autonomousConfined
    }
    if (body.agentSecrets !== undefined) {
      // Les variables du serveur sont les secrets de l'instance : seul un admin choisit
      // celles qu'un agent voit.
      if (!user.isAdmin) throw forbidden('agent_secrets_admin_only', 'Only an administrator can choose the secrets agents see.')
      const reserved = body.agentSecrets.find(isReservedVariable)
      if (reserved) {
        throw new HttpError(400, 'agent_secret_reserved', '{name} is set by Solera or leads to the host: it cannot be shared with agents.', { name: reserved })
      }
      // Vaut au prochain lancement du CLI : un runner déjà lancé garde son environnement.
      patch.agentSecrets = [...new Set(body.agentSecrets)].sort()
    }
    if (body.sealedDomains !== undefined || body.sealedPrepareCommand !== undefined) {
      // Ce qu'une session `sealed` peut joindre, et ce qu'elle lance réseau ouvert : la
      // frontière même du profil, qu'un admin seul déplace.
      if (!user.isAdmin) throw forbidden('sealed_network_admin_only', 'Only an administrator can choose what a sealed session reaches.')
      // Vaut au prochain lancement du CLI, et pour la commande, aux sessions pas encore préparées.
      if (body.sealedDomains !== undefined) patch.sealedDomains = [...new Set(body.sealedDomains)].sort()
      if (body.sealedPrepareCommand !== undefined) patch.sealedPrepareCommand = body.sealedPrepareCommand
    }
    if (body.podMemoryLimit !== undefined) {
      const pods = environments.pods
      if (!pods) throw new HttpError(409, 'pod_memory_outside_cluster', 'This server does not run in Kubernetes: a project has no pod memory to set.')
      if (body.podMemoryLimit !== null && body.podMemoryLimit > pods.memory.max) {
        throw new HttpError(400, 'pod_memory_too_high', 'A project pod can have at most {max} MiB of memory.', { max: Math.floor(pods.memory.max / 1024 ** 2) })
      }
      // Le pod qui tourne garde sa limite : la nouvelle vaut au prochain démarrage, que
      // Services propose (redémarrer le pod).
      patch.podMemoryLimit = body.podMemoryLimit
    }

    if (Object.keys(patch).length > 0) {
      await ctx.db.update(projects).set(patch).where(eq(projects.id, id))
    }
    if (patch.defaultConfig !== undefined && registry) {
      await refreshConversationConfigs(ctx.db, registry, { projectId: id })
    }
    return { ok: true }
  })

  /**
   * L'environnement par défaut du projet, et ceux qu'on peut y choisir : ce que proposent
   * ses réglages et le brouillon d'une session.
   */
  app.get('/api/projects/:id/environments', async (request): Promise<ProjectEnvironmentsDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)
    const current = environmentOf(project)
    const suggested =
      sameEnvironment(current, MACHINE_ENVIRONMENT) && environments.hasDevcontainer(id) ? DEVCONTAINER_ENVIRONMENT : null
    const pods = environments.pods
    return {
      default: current,
      choices: environments.choices(id),
      suggested,
      autonomousConfined: project.autonomousConfined,
      agentSecrets: project.agentSecrets,
      sealedDomains: project.sealedDomains,
      sealedPrepareCommand: project.sealedPrepareCommand,
      podMemory: pods ? { limit: project.podMemoryLimit, ...pods.memory } : null,
    }
  })

  /**
   * Le `devcontainer.json` du projet (#143) : celui du dépôt, qu'on ne fait que nommer,
   * ou celui que Solera garde hors du dépôt pour un projet qui n'en a pas, et que ses
   * réglages éditent. Rien n'est jamais écrit dans le projet.
   */
  const managed = managedDevcontainers(ctx.config.paths)
  const trust = devcontainerTrust(ctx.config.paths)

  /**
   * La confiance du projet, celui qui l'a donnée nommé plutôt que désigné par son id. Un
   * `.devcontainer/` trop gros pour être lu n'en a pas : les réglages s'affichent quand
   * même, et le démarrage dira pourquoi il refuse.
   */
  const trustOf = (project: { id: string; workspacePath: string }) => {
    let state: DevcontainerTrustDto | null
    try {
      state = trust.state(project)
    } catch {
      return null
    }
    if (!state?.trustedBy) return state
    const by = ctx.db.select({ name: users.displayName }).from(users).where(eq(users.id, state.trustedBy)).get()
    return { ...state, trustedBy: by?.name ?? null }
  }

  app.get('/api/projects/:id/devcontainer', async (request): Promise<ProjectDevcontainerDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)
    const own = devcontainerConfigOf(project.workspacePath)
    const kept = managed.read(id)
    return {
      repository: own ? relative(project.workspacePath, own) : null,
      managed: kept,
      template: defaultDevcontainerJson(project.name, project.workspacePath, environments.pods !== null),
      trust: trustOf(project),
    }
  })

  /**
   * Faire confiance au `devcontainer.json` du dépôt (#402), tel que la personne l'a lu :
   * l'empreinte envoyée doit être encore celle des fichiers. Le propriétaire seul.
   */
  app.post('/api/projects/:id/devcontainer/trust', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const body = trustProjectDevcontainerBodySchema.parse(request.body)
    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_edit_forbidden', 'Only the owner can modify this project.')
    }
    if (!(await trust.trust(project, body.hash, user.id))) {
      throw new HttpError(409, 'devcontainer_trust_stale', 'The devcontainer.json or a file it uses changed since you read it: review it again.')
    }
    return { ok: true }
  })

  app.put('/api/projects/:id/devcontainer', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const body = putProjectDevcontainerBodySchema.parse(request.body)
    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_edit_forbidden', 'Only the owner can modify this project.')
    }
    try {
      await managed.write(id, body.content)
    } catch (err) {
      if (err instanceof InvalidDevcontainerError) throw badRequest('devcontainer_invalid', err.message, { detail: err.message })
      throw err
    }
    return { ok: true }
  })

  /**
   * Retire celui de Solera. Un projet qui y faisait tourner ses sessions par défaut, sans
   * `devcontainer.json` à lui, revient à l'hôte : un défaut qu'on ne sait plus lancer
   * ferait échouer chaque session ouverte ensuite. Confiné, il le reste là où la
   * plateforme sait confiner : le retrait ne relâche pas le confinement en silence.
   * Dans un cluster, il reste au dev container, sur l'image par défaut des pods (#408).
   */
  app.delete('/api/projects/:id/devcontainer', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_edit_forbidden', 'Only the owner can modify this project.')
    }
    await managed.remove(id)
    if (project.toolchain === 'devcontainer' && !devcontainerConfigOf(project.workspacePath) && !environments.pods) {
      // Le réglage du projet revient à la machine, confinée s'il l'était et si ce serveur sait la confiner.
      const confinable = environments.choices(id).some((choice) => sameEnvironment(choice, MACHINE_WORKSPACE_ENVIRONMENT))
      const host = isConfined(environmentOf(project)) && confinable ? MACHINE_WORKSPACE_ENVIRONMENT : MACHINE_ENVIRONMENT
      await ctx.db.update(projects).set(environmentColumns(host)).where(eq(projects.id, id))
    }
    return { ok: true }
  })

  /**
   * Les ports du dev container du projet et l'adresse de l'hôte où chacun est servi
   * (#141) : l'aperçu web traduit le port qu'un agent cite, Services les montre. Dans un
   * cluster, ceux du pod du projet publiés sur le tailnet (#309).
   */
  app.get('/api/projects/:id/ports', async (request): Promise<ForwardedPortDto[]> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    await loadVisibleProject(id, user.id)
    return environments.containers?.forwardedPorts?.(id) ?? []
  })

  app.delete('/api/projects/:id', { onResponse: listsChanged(bus) }, async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }

    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_delete_forbidden', 'Only the owner can delete this project.')
    }

    // Les conversations du projet partent en cascade, donc leurs pièces jointes
    // aussi : leurs fichiers doivent être retirés du disque avant.
    const owned = ctx.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(eq(conversations.projectId, id))
      .all()
    await attachments.removeForConversations(owned.map((row) => row.id))
    const tickets = ctx.db.select({ id: cards.id }).from(cards).where(eq(cards.projectId, id)).all()
    await attachments.removeForCards(tickets.map((row) => row.id))
    // Même raison pour l'index de recherche, que la cascade SQL n'atteint pas.
    for (const row of owned) dropConversation(ctx.db, row.id)

    // Le workspace sur disque n'est jamais touché : Solera pointe dessus, ne le possède
    // pas. Les shells du projet, en revanche, tournent en son nom : on les ferme.
    terminals.closeForProject(id)
    // Dans un cluster, son pod s'arrête, et les volumes de ses services (#386) partent
    // avec lui : ils sont à Solera, pas au dépôt. Un pod qui ne s'arrête pas n'empêche
    // pas la suppression : il se retrouve dans Services.
    await environments.pods?.removeProject(id).catch((err: unknown) => {
      request.log.warn({ err, projectId: id }, 'could not remove the pod of a deleted project')
    })
    // Les skills du projet, eux, appartiennent à Solera. Avant la cascade, qui efface
    // les lignes dont on a besoin pour retrouver les skills désactivés.
    new SkillLibrary(ctx.db, ctx.config.paths.skillLibrary).removeProject(id)
    await managed.remove(id)
    await ctx.db.delete(projects).where(eq(projects.id, id))
    return reply.status(204).send()
  })

  /**
   * L'image du projet. Lisible par quiconque voit le projet, comme son nom.
   *
   * L'URL donnée au client porte la date de l'image : chaque version a la sienne, d'où
   * le cache immuable.
   */
  app.get('/api/projects/:id/image', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    await loadVisibleProject(id, user.id)

    const image = readProjectImage(ctx.db, id)
    if (!image) throw notFound('project_image_not_found', 'This project has no image.')

    return (
      reply
        .type(image.mimeType)
        .header('x-content-type-options', 'nosniff')
        // Un SVG ouvert dans son propre onglet est un document, scripts compris, et il
        // vient parfois d'un dépôt cloné : le bac à sable le réduit à une image.
        .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header('cache-control', 'private, max-age=31536000, immutable')
        .send(image.data)
    )
  })

  /** Une image choisie par une personne : elle n'est jamais provisoire. */
  app.put('/api/projects/:id/image', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_edit_forbidden', 'Only the owner can modify this project.')
    }

    const file = await request.file({ limits: { fileSize: MAX_PROJECT_IMAGE_BYTES } })
    if (!file) throw badRequest('no_file', 'No file received.')
    // `toBuffer` échoue quand la limite est franchie, comme pour les pièces jointes.
    const data = await file.toBuffer().catch(() => null)
    if (!data) {
      throw badRequest('project_image_too_large', 'Image is too large (maximum {maxKb} KB).', {
        maxKb: Math.round(MAX_PROJECT_IMAGE_BYTES / 1024),
      })
    }

    const mimeType = sniffProjectImage(data)
    if (!mimeType) {
      throw badRequest(
        'project_image_invalid',
        'Expected a PNG, JPEG, GIF, WebP or SVG image.',
      )
    }

    const image = writeProjectImage(ctx.db, id, { mimeType, data, provisional: false })
    return { image: projectImageDto(id, image) }
  })

  app.delete('/api/projects/:id/image', async (request, reply) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)
    if (project.ownerId !== user.id) {
      throw forbidden('project_edit_forbidden', 'Only the owner can modify this project.')
    }

    await ctx.db.delete(projectImages).where(eq(projectImages.projectId, id))
    return reply.status(204).send()
  })

  /**
   * Fichiers du répertoire de travail, pour l'autocomplétion des mentions.
   *
   * Portée par le projet plutôt que par la conversation : la barre de saisie propose
   * déjà des mentions avant qu'une conversation existe. Le worktree, quand il est
   * choisi, change le dossier consulté.
   */
  /**
   * Les candidats du projet : les composants que ses agents ont créés dans leurs
   * prototypes faute de les trouver dans le DS lié, en attente d'une décision.
   */
  app.get('/api/projects/:id/prototypes', async (request): Promise<ProjectPrototypesDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)
    if (!project.designSystemPath) return { directory: null, candidates: [] }
    const directory = join(
      prototypesOfDesignSystem(ctx.config.paths.prototypes, project.designSystemPath),
      project.id,
    )
    return { directory, candidates: await listCandidates(directory) }
  })

  app.get('/api/projects/:id/files', async (request): Promise<FileMatchListDto> => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const { q, worktreeId } = request.query as { q?: string; worktreeId?: string }
    const cwd = projectCwd(ctx.db, id, user.id, worktreeId)

    return { files: await searchFiles(cwd, q ?? '') }
  })

  app.get('/api/projects/:id/branches', async (request) => {
    const user = requireUser(request)
    const { id } = request.params as { id: string }
    const project = await loadVisibleProject(id, user.id)

    const git = await readGitStatus(project.workspacePath)
    if (!git) return { branches: [], current: null }

    return { branches: await listBranches(project.workspacePath), current: git.branch }
  })
}
