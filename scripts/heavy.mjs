#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { holdHeavyLock } from './checks/heavy-lock.mjs'

/**
 * Lance une commande lourde dans la file d'attente des tâches lourdes
 * (`scripts/checks/heavy-lock.mjs`) :
 *
 *   node scripts/heavy.mjs turbo run typecheck
 */

await holdHeavyLock()
const [command, ...args] = process.argv.slice(2)
// `shell` sous Windows : les binaires de node_modules/.bin y sont des scripts `.cmd`.
const child = spawn(command, args, { stdio: 'inherit', shell: process.platform === 'win32' })
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
