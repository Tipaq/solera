import { MAX_ATTACHMENT_BYTES, type AttachmentDto } from '@solera/protocol'
import { ApiRequestError, api } from './api'
import { translate } from './i18n'

/** Téléverse un fichier et retourne sa fiche. */
export async function uploadAttachment(file: File, endpoint = '/api/attachments'): Promise<AttachmentDto> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new ApiRequestError(
      413,
      'file_too_large',
      translate('attachments.tooLarge', {
        name: file.name,
        max: Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024),
      }),
    )
  }

  const body = new FormData()
  body.append('file', file, file.name)
  return api.upload<AttachmentDto>(endpoint, body, {
    fallback: { code: 'upload_failed', message: translate('composer.attachments.uploadFailed', { name: file.name }) },
  })
}

/** Retire une pièce jointe qui n'a pas encore été envoyée. */
export function discardAttachment(id: string): Promise<void> {
  return api.delete<void>(`/api/attachments/${id}`)
}

