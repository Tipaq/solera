import { locale, translate, type Translate } from './i18n'

/**
 * Les nombres de l'interface qui ne sont pas des comptes : tailles, durées, anciennetés,
 * tokens, dates. Une fonction pour chacun, dans la langue de l'interface, et nulle part
 * ailleurs (#347) : deux tailles écrites par deux fonctions divergent un jour, et la
 * même grandeur se lit alors de deux façons à deux endroits de l'écran.
 *
 * Les comptes accordés (« 3 cartes ») passent par `pluralOf`, pas par ici.
 *
 * Les fonctions qui écrivent une unité prennent `t` en dernier paramètre : les tests les
 * appellent sous Node avec un catalogue donné, sans changer la langue courante.
 */

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/* ------------------------------------------------------------------ tailles */

/**
 * Une taille sur disque ou en mémoire : « 512 octets », « 300 ko », « 21,5 Mo », « 1,4 Go ».
 *
 * Une décimale tant que le chiffre en a besoin pour bouger (sous 100), aucune au-delà :
 * « 740 Mo » se lit, « 740,3 Mo » ne dit rien de plus. Les octets s'écrivent en long,
 * parce que l'anglais court d'`Intl` est « 512 byte ».
 */
export function formatBytes(bytes: number, lang: string = locale()): string {
  const format = (value: number, unit: 'byte' | 'kilobyte' | 'megabyte' | 'gigabyte') =>
    new Intl.NumberFormat(lang, {
      style: 'unit',
      unit,
      unitDisplay: unit === 'byte' ? 'long' : 'short',
      maximumFractionDigits: unit === 'byte' || unit === 'kilobyte' || value >= 100 ? 0 : 1,
    }).format(value)
  if (bytes < 1024) return format(Math.max(0, Math.round(bytes)), 'byte')
  if (bytes < 1024 ** 2) return format(bytes / 1024, 'kilobyte')
  if (bytes < 1024 ** 3) return format(bytes / 1024 ** 2, 'megabyte')
  return format(bytes / 1024 ** 3, 'gigabyte')
}

/* ------------------------------------------------------------------ durées */

/**
 * La maille d'une durée :
 * - `precise` : un appel d'outil, une vérification — « 420 ms », « 3,4 s », « 3 min 05 » ;
 * - `seconds` : ce qui tourne sous les yeux et doit avancer — « 38 s », « 1 min 05 », « 2 h 05 » ;
 * - `minutes` : un passage terminé — « 20 s », « 12 min », « 1 h 05 » ;
 * - `coarse` : une seule unité, la plus grande qui reste vraie — « 4 min », « 3 h », « 2 j ».
 */
export type DurationGrain = 'precise' | 'seconds' | 'minutes' | 'coarse'

export function formatDuration(ms: number, grain: DurationGrain, t: Translate = translate): string {
  const span = Math.max(0, ms)
  if (grain === 'coarse') {
    const minutes = Math.round(span / MINUTE)
    if (minutes < 60) return t('format.duration.minutes', { value: Math.max(1, minutes) })
    const hours = Math.round(span / HOUR)
    if (hours < 24) return t('format.duration.hours', { value: hours })
    return t('format.duration.days', { value: Math.round(span / DAY) })
  }
  if (grain === 'minutes') {
    const minutes = Math.round(span / MINUTE)
    if (minutes < 1) return t('format.duration.seconds', { value: Math.max(1, Math.round(span / SECOND)) })
    if (minutes < 60) return t('format.duration.minutes', { value: minutes })
    return hoursMinutes(minutes, t)
  }
  if (grain === 'precise') {
    if (span < SECOND) return t('format.duration.ms', { value: Math.round(span) })
    if (span < MINUTE) {
      const seconds = new Intl.NumberFormat(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
      return t('format.duration.seconds', { value: seconds.format(Math.floor(span / 100) / 10) })
    }
  }
  const seconds = Math.floor(span / SECOND)
  if (seconds < 60) return t('format.duration.seconds', { value: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('format.duration.minutesSeconds', { minutes, seconds: twoDigits(seconds % 60) })
  return hoursMinutes(minutes, t)
}

function hoursMinutes(minutes: number, t: Translate): string {
  return t('format.duration.hoursMinutes', { hours: Math.floor(minutes / 60), minutes: twoDigits(minutes % 60) })
}

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

/**
 * Depuis combien de temps, en une unité : « 4 min », « 3 h », « 2 j ».
 *
 * L'écart seul, à l'appelant de dire « depuis » ou « il y a ». Pour une phrase entière
 * (« il y a 4 minutes »), c'est `relativeDate`. Une horloge en retard ne rend pas de
 * durée négative.
 */
export function formatAge(ts: number, now: number = Date.now(), t: Translate = translate): string {
  return formatDuration(now - ts, 'coarse', t)
}

/** « dans 20 min », « dans 3 j » : une échéance, en une unité ; « maintenant » une fois passée. */
export function formatIn(ms: number, t: Translate = translate): string {
  if (ms <= 0) return t('format.now')
  return t('format.in', { span: formatDuration(ms, 'coarse', t) })
}

/* ------------------------------------------------------------------ tokens */

/**
 * Un nombre de tokens : « 850 », « 12,3 k », « 1,2 M ».
 *
 * `compact` ne garde pas de décimale sous le million (« 12 k ») : pour une jauge de
 * quatorze pixels, ou une taille qu'on lit d'un coup d'œil. `exact` écrit le nombre au
 * token près, groupé selon la langue (« 12 345 ») : pour un compteur qui avance, dont
 * c'est le mouvement qui renseigne.
 */
export function formatTokens(
  count: number,
  { style = 'short', lang = locale() }: { style?: 'short' | 'compact' | 'exact'; lang?: string } = {},
): string {
  if (style === 'exact') return new Intl.NumberFormat(lang).format(count)
  return new Intl.NumberFormat(lang, {
    notation: 'compact',
    maximumFractionDigits: style === 'compact' && count < 1_000_000 ? 0 : 1,
  }).format(count)
}

/* ------------------------------------------------------------------ dates */

/**
 * Date et heure d'un instant : « mar. 4 nov., 14:05 ». `timeZone` le lit à l'heure du
 * serveur, celle d'un motif cron ; absent, à celle du poste.
 */
export function formatDateTime(ts: number, { lang = locale(), timeZone }: { lang?: string; timeZone?: string } = {}): string {
  return new Intl.DateTimeFormat(lang, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone }).format(ts)
}

/** Le jour, écrit court : « 20 oct. ». */
export function formatDay(ts: number, lang: string = locale()): string {
  return new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short' }).format(ts)
}

/** Le jour en toutes lettres : « lundi 10 novembre ». */
export function formatDayLong(ts: number, lang: string = locale()): string {
  return new Intl.DateTimeFormat(lang, { weekday: 'long', day: 'numeric', month: 'long' }).format(ts)
}

/** L'heure seule : « 14:05 ». */
export function formatTime(ts: number, lang: string = locale()): string {
  return new Intl.DateTimeFormat(lang, { hour: '2-digit', minute: '2-digit' }).format(ts)
}

/** La date seule, en chiffres : « 04/11/2026 ». */
export function formatDate(ts: number | string, lang: string = locale()): string {
  return new Date(ts).toLocaleDateString(lang)
}

/** L'instant complet, pour une infobulle : « 04/11/2026 14:05:12 ». */
export function formatTimestamp(ts: number | string, lang: string = locale()): string {
  return new Date(ts).toLocaleString(lang)
}
