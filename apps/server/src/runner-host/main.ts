import { hostEnvironment } from '../environments/host.js'
import { CURRENT_VERSION } from '../update/version.js'
import type { RunnerHostBoot } from '../runner-hosts/launcher.js'
import { RunnerHost } from './host.js'
import { ProcessLedger } from './ledger.js'
import { InsideEnvironment } from './inside.js'
import { preferBundledPty } from './pty.js'
import { createRunner } from './runners.js'
import { openSpool } from './spool.js'

/**
 * Le process d'un hôte de runner (ADR 0006), lancé détaché par le serveur. Il lit sa
 * configuration sur stdin, puis appelle le serveur et n'en dépend plus : il survit à
 * ses redémarrages.
 */
async function readBoot(): Promise<RunnerHostBoot> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as RunnerHostBoot
}

const write = (line: string) => process.stdout.write(`${new Date().toISOString()} [runner-host ${process.pid}] ${line}\n`)

const boot = await readBoot()
if (boot.bundledPty) preferBundledPty()
const spool = openSpool(boot.spoolDir)
// Ce qu'un hôte mort sans s'arrêter a laissé dans le conteneur, avant de rien lancer (#416).
const ledger = boot.ledgerDir ? new ProcessLedger(boot.ledgerDir) : undefined
const swept = (await ledger?.sweep()) ?? []
if (swept.length > 0) write(`${swept.length} groupe(s) de processus laissé(s) par l'hôte précédent, tué(s)`)
const host = new RunnerHost({
  url: boot.url,
  token: boot.token,
  version: CURRENT_VERSION,
  // Dans un pod ou un conteneur, l'environnement que ses runners lisent (#653).
  environment: boot.environment ? new InsideEnvironment(boot.environment) : hostEnvironment,
  createRunner,
  spool,
  log: write,
  orphanMs: boot.orphanMs,
  processGraceMs: boot.processGraceMs,
  ...(ledger ? { ledger } : {}),
  onExit: (reason) => {
    // La connexion est déjà fermée : seulement dans le fichier.
    write(`fin : ${reason}`)
    spool.close()
    process.exit(0)
  },
})

// Les runners relaient la stderr de leurs CLI sur celle de l'hôte (`json-rpc-stdio.ts`) :
// elle reste dans le fichier de log, et part aussi au serveur (#668).
const stderrWrite = process.stderr.write.bind(process.stderr) as (...args: unknown[]) => boolean
process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  try {
    host.relayStderr(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
  } catch {
    // Le relais ne doit jamais empêcher l'écriture locale.
  }
  return stderrWrite(chunk, ...rest)
}) as typeof process.stderr.write

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    host.log(`${signal} reçu, arrêt des runners`)
    void host.close(signal).finally(() => {
      spool.close()
      process.exit(0)
    })
  })
}

host.log(`démarrage, serveur ${boot.url}`)
host.connect()
