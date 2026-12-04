/**
 * Assemble l'arbre d'exécution distribué, commun au tarball de release et à
 * l'image Docker :
 *
 *   out/
 *   ├── VERSION               version publiée (X.Y.Z)
 *   ├── package.json          dépendances d'exécution seules, sans le workspace
 *   ├── server/               bundle du daemon (main.js, cli/, migrations/)
 *   ├── web/                  frontend buildé
 *   ├── deploy/               modèles du service (systemd, launchd), config d'exemple
 *   └── install.sh            pour que l'archive sache se réinstaller
 *
 * Le bundle tsup laisse toutes les dépendances runtime externes (modules natifs
 * et SDK Claude en tête) : l'appelant doit ensuite lancer `npm install
 * --omit=dev` dans `out/` pour matérialiser node_modules sur l'architecture
 * cible. Usage : node scripts/stage-runtime.mjs <outdir>
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const outDir = process.argv[2]
if (!outDir) {
  console.error('usage: node scripts/stage-runtime.mjs <outdir>')
  process.exit(1)
}

const root = resolve(import.meta.dirname, '..')
const out = resolve(outDir)

const serverDist = join(root, 'apps/server/dist')
const webDist = join(root, 'apps/web/dist')
for (const dir of [serverDist, webDist]) {
  if (!existsSync(join(dir, dir === serverDist ? 'main.js' : 'index.html'))) {
    console.error(`build manquant: ${dir} (lancer \`pnpm build\` d'abord)`)
    process.exit(1)
  }
}

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

cpSync(serverDist, join(out, 'server'), { recursive: true })
cpSync(webDist, join(out, 'web'), { recursive: true })
mkdirSync(join(out, 'deploy'), { recursive: true })
cpSync(join(root, 'deploy/solera.service.tmpl'), join(out, 'deploy/solera.service.tmpl'))
cpSync(join(root, 'deploy/solera.plist.tmpl'), join(out, 'deploy/solera.plist.tmpl'))
cpSync(join(root, 'deploy/config.example.toml'), join(out, 'deploy/config.example.toml'))
cpSync(join(root, 'install.sh'), join(out, 'install.sh'))

const serverPkg = JSON.parse(readFileSync(join(root, 'apps/server/package.json'), 'utf8'))

/**
 * La version que le lockfile a posée, et non la plage de package.json : `npm install`
 * dans l'arbre distribué n'a pas de lockfile, et un `^0.3.301` y devient la dernière
 * version publiée. C'est ainsi que la v0.24.0 a embarqué le SDK Claude 0.3.333, qui
 * exige un Claude Code plus récent que celui que Solera installe (PREFERRED_CLI_RELEASES).
 */
function lockedVersion(name) {
  const manifest = join(root, 'apps/server/node_modules', name, 'package.json')
  if (!existsSync(manifest)) {
    console.error(`dépendance non installée: ${name} (lancer \`pnpm install --frozen-lockfile\` d'abord)`)
    process.exit(1)
  }
  return JSON.parse(readFileSync(manifest, 'utf8')).version
}

/**
 * Un alias (`"zod4": "npm:zod@^4.2.0"`) garde sa forme `npm:<paquet>@<version>` : sous son
 * seul nom, npm chercherait un paquet `zod4` qui n'existe pas, et la v0.28.0 n'a pas pu
 * se construire pour cette raison.
 */
function pinnedSpec(name, spec) {
  const version = lockedVersion(name)
  const alias = /^npm:((?:@[^/]+\/)?[^@]+)@/.exec(spec)
  return alias ? `npm:${alias[1]}@${version}` : version
}

const dependencies = Object.fromEntries(
  Object.entries(serverPkg.dependencies)
    .filter(([, spec]) => !spec.startsWith('workspace:'))
    .map(([name, spec]) => [name, pinnedSpec(name, spec)]),
)

const version = (process.env.SOLERA_VERSION ?? 'dev').replace(/^v/, '')
writeFileSync(join(out, 'VERSION'), `${version}\n`)
writeFileSync(
  join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: 'solera-runtime',
      version,
      private: true,
      type: 'module',
      // Reprend l'exigence de la racine dans l'arbre distribue : un `npm rebuild` ou un
      // `npm install` lance sous un Node trop vieux doit le dire, plutot que de laisser
      // decouvrir l'incompatibilite au premier crash.
      engines: { node: '>=22.14' },
      dependencies,
    },
    null,
    2,
  )}\n`,
)

console.log(`arbre d'exécution assemblé dans ${out} (version ${version})`)
