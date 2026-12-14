import { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import type { Options, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk'
import type { Process } from '../../environments/process.js'
import type { EnvironmentProvider } from '../../environments/provider.js'
import { StderrTail } from '../stderr-tail.js'

export interface ClaudeSpawner {
  /** À passer au SDK en `spawnClaudeCodeProcess`. */
  spawn: NonNullable<Options['spawnClaudeCodeProcess']>
  /**
   * L'erreur du SDK, complétée de la fin du stderr : « exited with code 1 » seul ne dit
   * pas pourquoi le CLI est mort.
   */
  explain(err: unknown): Error
}

/**
 * Le `spawnClaudeCodeProcess` du SDK, branché sur un fournisseur d'environnement : le
 * SDK compose la commande et ses arguments, le fournisseur décide où elle tourne.
 *
 * Le SDK ne lit plus la sortie d'erreur d'un processus qu'il n'a pas lancé lui-même :
 * ni l'option `stderr`, ni la queue qu'il joint à ses erreurs de sortie. On relaie la
 * première ici, et on garde la seconde pour `explain`, sans quoi une session morte au
 * démarrage n'aurait plus d'explication dans le fil.
 */
export function claudeSpawner(
  environment: EnvironmentProvider,
  onStderr: (data: string) => void,
): ClaudeSpawner {
  const tail = new StderrTail()
  return {
    spawn: ({ command, args, cwd, env, signal }) => {
      tail.reset()
      const child = environment.spawn({ command, args, cwd, env, signal })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (data: string) => {
        tail.push(data)
        onStderr(data)
      })
      return spawnedProcess(child)
    },
    explain: (err) => {
      const error = err instanceof Error ? err : new Error(String(err))
      const stderr = tail.toString().trim()
      if (!stderr || error.message.includes(stderr)) return error
      // La forme du SDK quand il lance le CLI lui-même.
      const explained = new Error(`${error.message}. stderr: ${stderr}`, { cause: error })
      explained.name = error.name
      return explained
    },
  }
}

/**
 * Un processus de Solera, tel que le SDK le lit : ses flux, `exit` et `error` en
 * événements. C'est la seule frontière où un processus redevient un objet de Node.
 */
export function spawnedProcess(child: Process): SpawnedProcess {
  return new SdkProcess(child)
}

class SdkProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin: Writable
  readonly stdout: Readable
  killed = false
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  private ended = false

  constructor(private readonly child: Process) {
    super()
    this.stdin = child.stdin
    this.stdout = child.stdout
    void child.exit.then((exit) => {
      this.ended = true
      // Comme Node pour un processus qui n'a pas démarré : `error`, sans `exit`.
      if (exit.error) {
        if (this.listenerCount('error')) this.emit('error', exit.error)
        return
      }
      this.exitCode = exit.code
      this.signalCode = exit.signal
      this.emit('exit', exit.code, exit.signal)
    })
  }

  /** Le SIGKILL qui suit un SIGTERM resté sans effet doit passer : le signal est transmis. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.ended) return false
    this.killed = true
    this.child.kill(signal)
    return true
  }
}
