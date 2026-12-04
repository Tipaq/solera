/**
 * Le texte borné à `max` caractères, `tail` compris : un titre, un extrait, une sortie
 * de commande qu'on montre sans la transporter entière.
 */
export function clip(text: string, max: number, tail = '…'): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - tail.length)).trimEnd()}${tail}`
}

/** Le message d'une erreur quelconque : le sien si c'en est une, sa forme texte sinon. */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Ancienneté en clair, pour un agent : un horodatage absolu l'obligerait à faire la soustraction. */
export function ago(ts: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - ts) / 60_000))
  if (minutes < 1) return "à l'instant"
  if (minutes < 60) return `il y a ${minutes} min`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `il y a ${hours} h` : `il y a ${Math.round(hours / 24)} j`
}
