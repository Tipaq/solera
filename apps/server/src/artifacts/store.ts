import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { artifacts, type Db } from '@solera/db'
import type { ArtifactDto } from '@solera/protocol'
import { sniffMimeType } from '../attachments/store.js'

export type ArtifactRow = typeof artifacts.$inferSelect

export function toArtifactDto(row: ArtifactRow): ArtifactDto {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    caption: row.caption,
    createdAt: row.createdAt,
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
    return toArtifactDto(row)
  }

  get(id: string): ArtifactRow | undefined {
    return this.db.select().from(artifacts).where(eq(artifacts.id, id)).get()
  }
}
