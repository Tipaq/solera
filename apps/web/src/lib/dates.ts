import { locale } from './i18n'

/**
 * Ancienneté d'un horodatage, dans la langue de l'interface.
 *
 * Calculée ici et non par git : `%cr` sort dans la langue du serveur, qui n'est pas
 * celle du lecteur, et se fige au moment de la requête alors qu'une liste de commits
 * reste affichée longtemps.
 */
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['second', 60],
  ['minute', 60],
  ['hour', 24],
  ['day', 30],
  ['month', 12],
  ['year', Infinity],
]

export function relativeDate(ts: number, now = Date.now()): string {
  const format = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' })

  let value = (ts - now) / 1000
  for (const [unit, size] of UNITS) {
    if (Math.abs(value) < size) {
      // Au-delà d'un jour, on compte des jours de calendrier et non des tranches de
      // 24 h : une échéance à minuit dans neuf jours est « dans 9 jours » toute la
      // journée, et pas « dans 8 jours » passé midi (#271).
      if (unit === 'day') return format.format(calendarDays(ts, now), 'day')
      return format.format(Math.round(value), unit)
    }
    value /= size
  }
  return format.format(Math.round(value), 'year')
}

/** Les minuits franchis de `from` à `to`, dans le fuseau du lecteur. */
function calendarDays(to: number, from: number): number {
  const day = (ts: number) => new Date(ts).setHours(0, 0, 0, 0)
  // Arrondi : un passage à l'heure d'été ou d'hiver fait un jour de 23 ou 25 heures.
  return Math.round((day(to) - day(from)) / 86_400_000)
}

/**
 * Une échéance est un jour, pas un instant.
 *
 * Elle se stocke comme n'importe quel horodatage — un entier de millisecondes, comme
 * le reste du schéma, et les chronologies à venir s'en servent telles quelles — mais
 * elle se pose et se lit à la journée. Ces fonctions sont la charnière entre les deux,
 * et le minuit choisi est celui du lecteur : une date posée le 20 doit se relire
 * le 20, sans qu'un décalage horaire la rende au 19 au soir.
 */
export function dayInputValue(ts: number): string {
  const date = new Date(ts)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

/** Le minuit local du jour saisi, ou `null` quand le champ est vide ou incomplet. */
export function dayFromInput(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) return null
  const ts = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
  return Number.isNaN(ts) ? null : ts
}

/**
 * Ancienneté courte d'une ligne de liste (« il y a 5 min », « il y a 3 h », « il y a
 * 2 j ») : des minutes sous l'heure, des heures jusqu'à deux jours, des jours ensuite.
 */
export function shortAgo(ts: number, now = Date.now()): string {
  const format = new Intl.RelativeTimeFormat(locale(), { style: 'short' })
  const minutes = (now - ts) / 60_000
  if (minutes < 60) return format.format(-Math.max(1, Math.round(minutes)), 'minute')
  if (minutes < 60 * 48) return format.format(-Math.round(minutes / 60), 'hour')
  return format.format(-Math.round(minutes / 1440), 'day')
}
