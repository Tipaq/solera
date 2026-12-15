# Protections GitHub du dépôt

Le broker de push (`push_branch`, `apps/server/src/reviews/branch-broker.ts`) refuse le push forcé, le push sur la branche par défaut ou sur celle d'une carte parente, et un commit touchant `.github/workflows/` sans accord humain. **Il ne borne que ce qui passe par lui.** Un `git push` direct, un autre outil ou un jeton trop puissant l'ignorent. Les mêmes règles sont donc posées chez GitHub, où elles valent pour tout le monde.

## Ce qu'on pose

1. **Ruleset sur `main`** (Settings → Rules → Rulesets → New branch ruleset, cible : branche par défaut, application « Active ») :
   - Restrict deletions
   - Block force pushes
   - Require a pull request before merging, avec « Require review from Code Owners »
   - Require status checks to pass : `ci`
   - Bypass list : **vide**.
2. **`.github/CODEOWNERS`** (dans le dépôt) : `.github/workflows/` et `.github/actions/` demandent l'approbation de `@Tipaq`.
3. **Jeton de Solera sans contournement.** Solera pousse et ouvre ses PR avec un jeton qui n'est ni celui d'un admin du dépôt ni dans la bypass list : compte machine distinct, ou GitHub App, avec le rôle Write seulement. Un jeton admin contourne le ruleset et la protection ne protège plus rien.
   - Côté serveur, rien à changer : `forge.ts` passe le jeton à `gh` par `GH_TOKEN`, le helper `git-credential/` le sert à `git`. Il suffit d'enregistrer ce jeton comme identifiant GitHub de l'utilisateur.
   - Le jeton ne doit pas pouvoir fusionner sans les contrôles : la fusion reste faite par le serveur avec `--match-head-commit`, que GitHub ne sait pas remplacer (il ignore ce qu'a relu la session de revue).

## Vérifier

Avec le jeton de Solera, ces commandes doivent échouer :

```sh
git push origin HEAD:main            # refusé : PR obligatoire
git push --force origin un-commit:main   # refusé
git push origin :main                # refusé : suppression
```

Et une PR modifiant `.github/workflows/` ne se fusionne pas sans l'approbation de Tim.

## Autres dépôts gérés

Même ruleset et même `CODEOWNERS` (adapter les chemins). Le jeton de Solera reste le même, sans droit de contournement sur chacun d'eux.
