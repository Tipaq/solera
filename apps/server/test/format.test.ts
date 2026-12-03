import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { MessageKey, MessageParams } from '../../web/src/lib/i18n/index.js'

const { formatAge, formatBytes, formatDuration, formatIn, formatTokens } = await import('../../web/src/lib/format.js')
const { en } = await import('../../web/src/lib/i18n/catalog-en.js')
const { fr } = await import('../../web/src/lib/i18n/catalog-fr.js')

function translator(catalog: Record<string, string>) {
  return (key: MessageKey, params?: MessageParams) =>
    catalog[key]!.replace(/\{(\w+)\}/g, (whole, name: string) => (params && name in params ? String(params[name]) : whole))
}
const t = translator(fr)
const tEn = translator(en)

const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const NOW = 1_800_000_000_000
const MB = 1024 * 1024
/** `Intl` sépare par des espaces insécables : on les lit comme des espaces. */
const plain = (text: string) => text.replace(/[  ]/g, ' ')

test('formatBytes : une seule écriture des tailles, en français et en anglais (#347)', () => {
  assert.equal(plain(formatBytes(512, 'fr')), '512 octets')
  assert.equal(plain(formatBytes(512, 'en')), '512 bytes')
  assert.equal(plain(formatBytes(300 * 1024, 'fr')), '300 ko')
  assert.equal(plain(formatBytes(300 * 1024, 'en')), '300 kB')
  assert.equal(plain(formatBytes(21.5 * MB, 'fr')), '21,5 Mo')
  assert.equal(plain(formatBytes(21.5 * MB, 'en')), '21.5 MB')
  assert.equal(plain(formatBytes(740 * MB, 'fr')), '740 Mo')
  assert.equal(plain(formatBytes(1023.6 * MB, 'fr')), '1 024 Mo')
  assert.equal(plain(formatBytes(1024 * MB, 'fr')), '1 Go')
  assert.equal(plain(formatBytes(1480 * MB, 'fr')), '1,4 Go')
  assert.equal(plain(formatBytes(4.25 * 1024 * MB, 'fr')), '4,3 Go')
  assert.equal(plain(formatBytes(1480 * MB, 'en')), '1.4 GB')
})

test('formatDuration, maille « coarse » : une unité, au moins une minute', () => {
  assert.equal(formatDuration(10 * SEC, 'coarse', t), '1 min')
  assert.equal(formatDuration(3 * MIN, 'coarse', t), '3 min')
  assert.equal(formatDuration(59.6 * MIN, 'coarse', t), '1 h')
  assert.equal(formatDuration(2 * HOUR, 'coarse', t), '2 h')
  assert.equal(formatDuration(3 * DAY, 'coarse', t), '3 j')
  assert.equal(formatDuration(3 * DAY, 'coarse', tEn), '3 d')
  assert.equal(formatDuration(-5 * MIN, 'coarse', t), '1 min')
})

test('formatDuration, mailles « minutes » et « seconds »', () => {
  assert.equal(formatDuration(20 * SEC, 'minutes', t), '20 s')
  assert.equal(formatDuration(12 * MIN, 'minutes', t), '12 min')
  assert.equal(formatDuration(65 * MIN, 'minutes', t), '1 h 05')
  assert.equal(formatDuration(400, 'seconds', t), '0 s')
  assert.equal(formatDuration(38 * SEC, 'seconds', t), '38 s')
  assert.equal(formatDuration(65 * SEC, 'seconds', t), '1 min 05')
  assert.equal(formatDuration((2 * 3600 + 5 * 60 + 9) * SEC, 'seconds', t), '2 h 05')
})

test('formatDuration, maille « precise » : millisecondes, puis secondes au dixième', () => {
  assert.equal(formatDuration(420, 'precise', tEn), '420 ms')
  assert.equal(formatDuration(3_460, 'precise', tEn), '3.4 s')
  assert.equal(formatDuration(185 * SEC, 'precise', tEn), '3 min 05')
})

test('formatAge et formatIn : depuis, et dans', () => {
  assert.equal(formatAge(NOW - 3 * MIN, NOW, t), '3 min')
  // Une horloge en retard ne fait pas de durée négative.
  assert.equal(formatAge(NOW + 5 * MIN, NOW, t), '1 min')
  assert.equal(formatIn(-1, t), 'maintenant')
  assert.equal(formatIn(20 * MIN, t), 'dans 20 min')
  assert.equal(formatIn(3 * HOUR, t), 'dans 3 h')
  assert.equal(formatIn(2 * DAY, tEn), 'in 2 d')
})

test('formatTokens : court, compact, exact', () => {
  assert.equal(formatTokens(850, { lang: 'en' }), '850')
  assert.equal(formatTokens(12_345, { lang: 'en' }), '12.3K')
  assert.equal(plain(formatTokens(12_345, { lang: 'fr' })), '12,3 k')
  assert.equal(formatTokens(12_345, { style: 'compact', lang: 'en' }), '12K')
  assert.equal(formatTokens(1_250_000, { style: 'compact', lang: 'en' }), '1.3M')
  assert.equal(plain(formatTokens(12_345, { style: 'exact', lang: 'fr' })), '12 345')
})
