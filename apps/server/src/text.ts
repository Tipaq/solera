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
