import { cpSync, mkdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsup'
import main from './tsup.config.js'

/**
 * L'hôte de runner (ADR 0006), construit à part dans `dist/runner-host/` : un dossier qui
 * se suffit, ses dépendances embarquées, pour pouvoir le monter tel quel dans un
 * environnement (#416). Les runners y sont des morceaux chargés à la demande
 * (`runners.ts`).
 *
 * esbuild ne sait pas embarquer un module natif : chaque `import 'node-pty'` passe par
 * `src/runner-host/pty.ts`, qui charge le `node-pty` de la machine ou, dans un conteneur,
 * le paquet `@homebridge/node-pty-prebuilt-multiarch` copié sous `pty/<cible>/` (#637).
 */
const base = Array.isArray(main) ? main[0] : main

/** Les cibles Linux que le bundle sert dans un pod ou un conteneur. */
const PTY_TARGETS = ['linux-x64', 'linux-arm64', 'linux-musl-x64', 'linux-musl-arm64']

/**
 * Une copie du paquet par cible, son module natif là où son chargeur le cherche d'abord
 * (`build/Release`) : il ne sait pas reconnaître musl tout seul.
 */
function copyPtyPrebuilds(outDir: string): void {
  const require = createRequire(import.meta.url)
  const root = dirname(require.resolve('@homebridge/node-pty-prebuilt-multiarch/package.json'))
  rmSync(join(outDir, 'pty'), { recursive: true, force: true })
  for (const target of PTY_TARGETS) {
    const into = join(outDir, 'pty', target)
    mkdirSync(join(into, 'build', 'Release'), { recursive: true })
    cpSync(join(root, 'package.json'), join(into, 'package.json'))
    cpSync(join(root, 'LICENSE'), join(into, 'LICENSE'))
    cpSync(join(root, 'lib'), join(into, 'lib'), { recursive: true, filter: (path) => !path.endsWith('.map') && !path.includes('.test.') })
    cpSync(join(root, 'prebuilds', target, 'pty.node'), join(into, 'build', 'Release', 'pty.node'))
  }
}

export default defineConfig({
  entry: { main: 'src/runner-host/main.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist/runner-host',
  clean: true,
  splitting: true,
  sourcemap: true,
  define: (base as { define?: Record<string, string> }).define,
  noExternal: [/.*/],
  esbuildOptions(options) {
    options.alias = { ...options.alias, 'node-pty': fileURLToPath(new URL('./src/runner-host/pty.ts', import.meta.url)) }
  },
  // Les dépendances CommonJS embarquées appellent `require` : un module ESM n'en a pas.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  onSuccess: async () => copyPtyPrebuilds('dist/runner-host'),
})
