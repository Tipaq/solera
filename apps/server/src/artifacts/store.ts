import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { and, asc, eq, sql } from 'drizzle-orm'
import { artifacts, type Db } from '@solera/db'
import type { ArtifactDto, ArtifactUsageDto } from '@solera/protocol'
import { sniffMimeType } from '../attachments/store.js'

const ORPHAN_GRACE_MS = 60_000

export type ArtifactRow = typeof artifacts.$inferSelect

export function toArtifactDto(row: ArtifactRow, version = 1): ArtifactDto {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    caption: row.caption,
    createdAt: row.createdAt,
    version,
    url: `/api/artifacts/${row.id}`,
  }
}

/**
 * Les artefacts : des fichiers que l'agent livre, figés au moment du partage.
 *
 * Le contenu est rangé une seule fois sous son empreinte sha256 : repartager le même
 * fichier, ou le livrer depuis deux fils, ne coûte qu'une ligne. Le nom sur disque ne
 * dépend donc ni du fil ni du nom d'origine, et rien ne le supprime avec une conversation.
 */
export class ArtifactStore {
  constructor(
    private readonly db: Db,
    readonly root: string,
  ) {}

  /** Où vit un contenu : deux niveaux pour qu'un dossier ne grossisse pas sans fin. */
  pathOf(sha256: string): string {
    return join(this.root, sha256.slice(0, 2), sha256)
  }

  async save(input: {
    conversationId: string
    projectId: string | null
    userId: string
    filename: string
    content: Buffer
    caption: string | null
  }): Promise<ArtifactDto> {
    const sha256 = createHash('sha256').update(input.content).digest('hex')
    const path = this.pathOf(sha256)

    // Une copie déjà là n'est pas réécrite. Écrite sous un nom provisoire puis renommée :
    // un arrêt en plein envoi ne doit jamais laisser un contenu tronqué sous son empreinte.
    if (!(await stat(path).catch(() => null))) {
      await mkdir(join(this.root, sha256.slice(0, 2)), { recursive: true })
      const partial = `${path}.${randomUUID()}.part`
      await writeFile(partial, input.content)
      await rename(partial, path)
    }

    const row: ArtifactRow = {
      id: randomUUID(),
      conversationId: input.conversationId,
      projectId: input.projectId,
      userId: input.userId,
      filename: input.filename,
      mimeType: sniffMimeType(input.content, input.filename),
      sizeBytes: input.content.byteLength,
      sha256,
      caption: input.caption,
      createdAt: Date.now(),
    }
    this.db.insert(artifacts).values(row).run()
    return toArtifactDto(row, this.versionsOf(row).length)
  }

  /**
   * Les versions d'un artefact : ce qui a été livré sous le même nom dans le même fil,
   * de la plus ancienne à la plus récente. L'agent n'a aucun identifiant à gérer, le
   * nom fait le regroupement.
   */
  versionsOf(row: ArtifactRow): ArtifactRow[] {
    return this.db
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.conversationId, row.conversationId), eq(artifacts.filename, row.filename)))
      .orderBy(asc(artifacts.createdAt), asc(artifacts.id))
      .all()
  }

  get(id: string): ArtifactRow | undefined {
    return this.db.select().from(artifacts).where(eq(artifacts.id, id)).get()
  }

  /**
   * Retire un artefact, et son contenu seulement si plus aucun autre n'y pointe : le
   * contenu est partagé par empreinte, donc supprimer une ligne ne libère rien tant
   * qu'une autre le lit encore. Rend si le fichier a été libéré.
   */
  async remove(id: string): Promise<{ removed: boolean; freed: boolean }> {
    const row = this.get(id)
    if (!row) return { removed: false, freed: false }
    this.db.delete(artifacts).where(eq(artifacts.id, id)).run()
    const shared = this.db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(eq(artifacts.sha256, row.sha256))
      .get()
    if (shared) return { removed: true, freed: false }
    await rm(this.pathOf(row.sha256), { force: true })
    return { removed: true, freed: true }
  }

  /** Les contenus du disque, avec leur taille : tout fichier de la racine, `.part` compris. */
  private async filesOnDisk(): Promise<{ name: string; path: string; size: number; mtimeMs: number }[]> {
    const found: { name: string; path: string; size: number; mtimeMs: number }[] = []
    const shelves = await readdir(this.root).catch(() => [])
    for (const shelf of shelves) {
      const dir = join(this.root, shelf)
      const names = await readdir(dir).catch(() => [])
      for (const name of names) {
        const info = await stat(join(dir, name)).catch(() => null)
        if (info?.isFile()) found.push({ name, path: join(dir, name), size: info.size, mtimeMs: info.mtimeMs })
      }
    }
    return found
  }

  async usage(): Promise<ArtifactUsageDto> {
    const rows = this.db
      .select({ count: sql<number>`count(*)`, logical: sql<number>`coalesce(sum(${artifacts.sizeBytes}), 0)` })
      .from(artifacts)
      .get()
    const known = new Set(
      this.db.selectDistinct({ sha256: artifacts.sha256 }).from(artifacts).all().map((row) => row.sha256),
    )
    let bytes = 0
    let orphanFiles = 0
    let orphanBytes = 0
    for (const file of await this.filesOnDisk()) {
      bytes += file.size
      if (!known.has(file.name)) {
        orphanFiles += 1
        orphanBytes += file.size
      }
    }
    return { count: rows?.count ?? 0, bytes, logicalBytes: rows?.logical ?? 0, orphanFiles, orphanBytes }
  }

  /**
   * Le ménage : retire les fichiers auxquels plus aucune ligne ne pointe — un envoi
   * interrompu, un contenu dont la ligne a été retirée à la main. Ne touche jamais un
   * contenu qu'un artefact lit encore.
   */
  async sweepOrphans(): Promise<{ files: number; bytes: number }> {
    const known = new Set(
      this.db.selectDistinct({ sha256: artifacts.sha256 }).from(artifacts).all().map((row) => row.sha256),
    )
    let files = 0
    let bytes = 0
    for (const file of await this.filesOnDisk()) {
      // Un envoi en cours a écrit son contenu avant d'insérer sa ligne : trop frais pour être orphelin.
      if (known.has(file.name) || Date.now() - file.mtimeMs < ORPHAN_GRACE_MS) continue
      await rm(file.path, { force: true })
      files += 1
      bytes += file.size
    }
    return { files, bytes }
  }
}
