import type { ProjectDto } from '@solera/protocol'
import {
  type Automation,
  type Translate,
  type What,
} from './automations'
import type { ScheduleTarget } from './schedules'

/**
 * Les tâches planifiées et leur **portée** (`actions.md` §1.J, AC-20) : ce que montrait la
 * page Planifiées, ses filtres, ses groupes, ce que dit une tuile et une ligne. Pur :
 * `ActionsView` (la portée) et l'éditeur le lisent, les tests aussi. L'état d'une action vient de
 * `lib/automations.ts` ; ici, ce qu'y ajoute la **portée** : le projet, le Savoir,
 * l'instance ou rien.
 */

/** Ce qu'une pastille de projet lit de lui. */
export type ScopeProject = Pick<ProjectDto, 'id' | 'name' | 'image' | 'color'>

/**
 * Où une tâche travaille : un projet (null quand on ne le voit plus), le vault (le
 * Savoir), le dossier de données de l'instance, ou un dossier vide à chaque passage.
 */
export type PlannedScope =
  | { kind: 'project'; projectId: string; project: ScopeProject | null }
  | { kind: 'vault' }
  | { kind: 'instance' }
  | { kind: 'none' }

export type PlannedItem = Automation & { scope: PlannedScope }

/** La portée d'une cible ; `projectOf` donne le projet quand on le voit. */
export function scopeOfTarget(target: ScheduleTarget, projectOf: (id: string) => ScopeProject | null): PlannedScope {
  return target.scope === 'project' ? { kind: 'project', projectId: target.projectId, project: projectOf(target.projectId) } : { kind: target.scope }
}

export const scopeKey = (scope: PlannedScope): string => (scope.kind === 'project' ? scope.projectId : scope.kind)

export function scopeLabel(scope: PlannedScope, t: Translate): string {
  switch (scope.kind) {
    case 'project':
      return scope.project?.name ?? t('planned.scope.unknown')
    case 'vault':
      return t('planned.scope.vault')
    case 'instance':
      return t('planned.scope.instance')
    case 'none':
      return t('planned.scope.none')
  }
}

export interface ScopeOption {
  key: string
  scope: PlannedScope
  count: number
}

const SCOPE_RANK: Record<PlannedScope['kind'], number> = { project: 0, vault: 1, instance: 2, none: 3 }

/** Les portées présentes, avec leur compte : les projets par nom, puis Savoir, Instance, Sans projet. */
export function scopeOptions(items: readonly PlannedItem[], t: Translate): ScopeOption[] {
  const options = new Map<string, ScopeOption>()
  for (const item of items) {
    const key = scopeKey(item.scope)
    const option = options.get(key) ?? { key, scope: item.scope, count: 0 }
    option.count += 1
    options.set(key, option)
  }
  return [...options.values()].sort(
    (a, b) => SCOPE_RANK[a.scope.kind] - SCOPE_RANK[b.scope.kind] || scopeLabel(a.scope, t).localeCompare(scopeLabel(b.scope, t)),
  )
}

/** Où part un lancement à la main (PLF-9). */
export function launchWhere(scope: PlannedScope, t: Translate): string {
  if (scope.kind === 'project') return t('planned.where.project', { name: scopeLabel(scope, t) })
  return t(`planned.where.${scope.kind}`)
}

/** « Chercher une tâche » : libellé, prompt, commande et nom de la portée (PLF-2). */
export function matchesPlannedQuery(item: PlannedItem, query: string, t: Translate): boolean {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return true
  return [item.label, item.prompt, item.command, scopeLabel(item.scope, t)].some((text) =>
    text?.toLocaleLowerCase().includes(needle),
  )
}

/* ------------------------------------------------------------------ le champ Portée (PLF-10) */

/** La portée où créer une tâche, ou dupliquer celle-ci. */
export function targetOf(scope: PlannedScope): ScheduleTarget {
  return scope.kind === 'project' ? { scope: 'project', projectId: scope.projectId } : { scope: scope.kind }
}

/** La valeur d'une option du champ Portée : `project:<id>`, `vault`, `instance`, `none`. */
export const targetValue = (target: ScheduleTarget): string => (target.scope === 'project' ? `project:${target.projectId}` : target.scope)

export function targetFromValue(value: string): ScheduleTarget | null {
  if (value.startsWith('project:')) return { scope: 'project', projectId: value.slice('project:'.length) }
  return value === 'vault' || value === 'instance' || value === 'none' ? { scope: value } : null
}

/** Pourquoi une portée est fermée : une commande vit dans un projet ; sans vault, pas de Savoir. */
export type ClosedTarget = 'commandOnly' | 'noVault'

export interface TargetOption {
  value: string
  target: ScheduleTarget
  closed: ClosedTarget | null
}

const byName = (a: ScopeProject, b: ScopeProject) => a.name.localeCompare(b.name)

/**
 * Les portées que propose l'éditeur : les projets par nom, Savoir, Instance
 * (administrateurs), Sans projet. `vault` : un dossier de vault est configuré.
 */
export function editorTargets(
  projects: readonly ScopeProject[],
  { admin, what, vault }: { admin: boolean; what: What; vault: boolean },
): TargetOption[] {
  const outside: ScheduleTarget[] = [{ scope: 'vault' }, ...(admin ? [{ scope: 'instance' } as const] : []), { scope: 'none' }]
  const closed = (target: ScheduleTarget): ClosedTarget | null => {
    if (target.scope === 'project') return null
    if (what === 'command') return 'commandOnly'
    return target.scope === 'vault' && !vault ? 'noVault' : null
  }
  return [
    ...[...projects].sort(byName).map((project) => ({ scope: 'project', projectId: project.id }) as const),
    ...outside,
  ].map((target) => ({ value: targetValue(target), target, closed: closed(target) }))
}

/** La portée proposée d'office : le premier projet, sinon le Savoir s'il existe, sinon sans projet. */
export function defaultTarget(projects: readonly ScopeProject[], { vault }: { vault: boolean }): ScheduleTarget {
  const [first] = [...projects].sort(byName)
  if (first) return { scope: 'project', projectId: first.id }
  return vault ? { scope: 'vault' } : { scope: 'none' }
}

/**
 * La portée qui convient à la nature choisie : une commande quitte le vault, l'instance
 * ou « Sans projet » pour le premier projet. Sans projet du tout, la portée reste, et
 * l'éditeur dit pourquoi il refuse d'enregistrer.
 */
export function fitTarget(target: ScheduleTarget, what: What, projects: readonly ScopeProject[]): ScheduleTarget {
  if (what !== 'command' || target.scope === 'project' || projects.length === 0) return target
  return defaultTarget(projects, { vault: false })
}

/** Le projet d'une portée ; null hors projet. */
export const projectOfTarget = (target: ScheduleTarget): string | null => (target.scope === 'project' ? target.projectId : null)
