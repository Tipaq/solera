import { hostEnvironment } from '../environments/host.js'
import { CURRENT_VERSION } from '../update/version.js'
import type { RunnerHostBoot } from '../runner-hosts/launcher.js'
import { RunnerHost } from './host.js'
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

const log = (line: string) => process.stdout.write(`${new Date().toISOString()} [runner-host ${process.pid}] ${line}\n`)

const boot = await readBoot()
const spool = openSpool(boot.spoolDir)
const host = new RunnerHost({
  url: boot.url,
  token: boot.token,
  version: CURRENT_VERSION,
  environment: hostEnvironment,
  createRunner,
  spool,
  log,
  orphanMs: boot.orphanMs,
  onExit: (reason) => {
    log(`fin : ${reason}`)
    spool.close()
    process.exit(0)
  },
})

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    log(`${signal} reçu, arrêt des runners`)
    void host.close(signal).finally(() => {
      spool.close()
      process.exit(0)
    })
  })
}

log(`démarrage, serveur ${boot.url}`)
host.connect()
