import { defineConfig } from 'tsup'
import main from './tsup.config.js'

/**
 * L'hôte de runner (ADR 0006), construit à part dans `dist/runner-host/` : un dossier qui
 * se suffit, ses dépendances embarquées, pour pouvoir le monter tel quel dans un
 * environnement (#416). Seul node-pty reste dehors, esbuild ne sait pas embarquer un
 * module natif. Les runners y sont des morceaux chargés à la demande (`runners.ts`).
 */
const base = Array.isArray(main) ? main[0] : main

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
  external: ['node-pty'],
  noExternal: [/^(?!node-pty$).*/],
  // Les dépendances CommonJS embarquées appellent `require` : un module ESM n'en a pas.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
})
