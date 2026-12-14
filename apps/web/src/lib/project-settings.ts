import {
  AGENT_SECRET_NAME,
  AGENT_SECRETS_MAX,
  PROJECT_CAP_MAX,
  SEALED_DOMAINS_MAX,
  SEALED_PREPARE_COMMAND_MAX,
  environmentKey,
  isSealedDomain,
  type ExecutionEnvironment,
  type ProjectDto,
  type ProjectEnvironmentsDto,
  type ProjectVisibility,
  POD_MEMORY_MIN,
} from '@solera/protocol'

/**
 * Le brouillon des réglages d'un projet (page projet v2, R-3) : les réglages simples se
 * modifient sans rien écrire, se comptent dans la barre du bas, et partent ensemble en
 * un seul `PATCH /api/projects/:id`.
 *
 * Le brouillon ne garde que les **modifications**, posées par-dessus l'enregistré : un
 * rafraîchissement du projet ne les écrase pas, et revenir à la valeur enregistrée
 * efface la modification d'elle-même.
 */
export interface ProjectSettingsFields {
  name: string
  workspacePath: string
  visibility: ProjectVisibility
  /** Le cap, vide quand il n'y en a pas : le champ ne connaît pas `null`. */
  cap: string
  color: string | null
  turnCheckpoints: boolean
  environment: ExecutionEnvironment
  autonomousConfined: boolean
  /**
   * Les secrets que voient ses sessions confinées (#403), tels qu'on les tape : des noms
   * de variables séparés par des espaces ou des virgules. Le serveur garde la liste.
   */
  agentSecrets: string
  /** Les domaines que joignent ses sessions `sealed` (#412), tels qu'on les tape, séparés par des espaces ou des virgules. */
  sealedDomains: string
  /** La commande de préparation de ses sessions `sealed`, vide quand il n'y en a pas. */
  sealedPrepareCommand: string
  /** La mémoire du pod dans Kubernetes, en octets (#310) ; null : le défaut. Absente hors cluster. */
  podMemoryLimit: number | null
}

export type SettingsField = keyof ProjectSettingsFields

/**
 * L'enregistré. Les champs qui viennent d'une requête à part (environnements, dev
 * container) n'y sont qu'une fois arrivés.
 */
export type SettingsBase = Partial<ProjectSettingsFields>
export type SettingsEdits = Partial<ProjectSettingsFields>

export function settingsBaseOf(
  project: Pick<ProjectDto, 'name' | 'workspacePath' | 'visibility' | 'color' | 'cap' | 'turnCheckpoints'>,
  environments?: ProjectEnvironmentsDto,
): SettingsBase {
  return {
    name: project.name,
    workspacePath: project.workspacePath,
    visibility: project.visibility,
    color: project.color,
    cap: project.cap ?? '',
    turnCheckpoints: project.turnCheckpoints,
    ...(environments
      ? {
          environment: environments.default,
          autonomousConfined: environments.autonomousConfined,
          agentSecrets: environments.agentSecrets.join(' '),
          sealedDomains: environments.sealedDomains.join(' '),
          sealedPrepareCommand: environments.sealedPrepareCommand ?? '',
        }
      : {}),
    ...(environments?.podMemory ? { podMemoryLimit: environments.podMemory.limit } : {}),
  }
}

/** Les noms d'une liste de secrets tapée : sans doublon, triés, comme le serveur les garde. */
export function secretNames(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))].sort()
}

/** Les domaines d'une liste tapée : en minuscules, sans doublon, triés, comme le serveur les garde. */
export function domainNames(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/[\s,]+/).filter(Boolean))].sort()
}

/** La forme qu'une valeur prend une fois enregistrée : c'est elle qu'on compare. */
function stored<K extends SettingsField>(field: K, value: ProjectSettingsFields[K]): unknown {
  if (field === 'environment') return environmentKey(value as ExecutionEnvironment)
  if (field === 'agentSecrets') return secretNames(value as string).join(' ')
  if (field === 'sealedDomains') return domainNames(value as string).join(' ')
  if (field === 'name' || field === 'cap' || field === 'sealedPrepareCommand') return (value as string).trim()
  return value
}

/** Les champs dont le brouillon diffère de l'enregistré, dans l'ordre de leur saisie. */
export function changedFields(base: SettingsBase, edits: SettingsEdits): SettingsField[] {
  return (Object.keys(edits) as SettingsField[]).filter((field) => {
    const value = edits[field]
    if (value === undefined || !(field in base)) return false
    return stored(field, value) !== stored(field, base[field]!)
  })
}

export function draftOf(base: SettingsBase, edits: SettingsEdits): SettingsBase {
  return { ...base, ...edits }
}

/** Le corps du `PATCH` : les seuls champs modifiés, sous la forme que le serveur attend. */
export function settingsPatchOf(base: SettingsBase, edits: SettingsEdits): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const field of changedFields(base, edits)) {
    const value = edits[field]!
    if (field === 'name') patch.name = (value as string).trim()
    else if (field === 'cap') patch.cap = (value as string).trim() || null
    else if (field === 'agentSecrets') patch.agentSecrets = secretNames(value as string)
    else if (field === 'sealedDomains') patch.sealedDomains = domainNames(value as string)
    else if (field === 'sealedPrepareCommand') patch.sealedPrepareCommand = (value as string).trim() || null
    else patch[field] = value
  }
  return patch
}

/**
 * Le brouillon une fois enregistré le `PATCH` tiré de `base` et `sent` : ce qui est parti
 * s'en retire, tel qu'il est parti. Un champ modifié pendant l'enregistrement y reste,
 * pour partir au suivant, comme celui que le `PATCH` n'a pas porté.
 */
export function unsentEdits(current: SettingsEdits, base: SettingsBase, sent: SettingsEdits): SettingsEdits {
  const rest: SettingsEdits = { ...current }
  for (const field of changedFields(base, sent)) {
    if (current[field] === sent[field]) delete rest[field]
  }
  return rest
}

export type DraftProblem =
  | 'nameEmpty'
  | 'pathEmpty'
  | 'capTooLong'
  | 'secretInvalid'
  | 'secretsTooMany'
  | 'domainInvalid'
  | 'domainsTooMany'
  | 'prepareCommandTooLong'

/** Ce qui empêche d'enregistrer le brouillon tel qu'il est, avant que le serveur le dise. */
export function draftProblem(draft: SettingsBase): DraftProblem | null {
  if (draft.name !== undefined && !draft.name.trim()) return 'nameEmpty'
  if (draft.workspacePath !== undefined && !draft.workspacePath.trim()) return 'pathEmpty'
  if (draft.cap !== undefined && draft.cap.trim().length > PROJECT_CAP_MAX) return 'capTooLong'
  if (draft.agentSecrets !== undefined) {
    const names = secretNames(draft.agentSecrets)
    if (names.some((name) => !AGENT_SECRET_NAME.test(name))) return 'secretInvalid'
    if (names.length > AGENT_SECRETS_MAX) return 'secretsTooMany'
  }
  if (draft.sealedDomains !== undefined) {
    const domains = domainNames(draft.sealedDomains)
    if (domains.some((domain) => !isSealedDomain(domain))) return 'domainInvalid'
    if (domains.length > SEALED_DOMAINS_MAX) return 'domainsTooMany'
  }
  if (draft.sealedPrepareCommand !== undefined && draft.sealedPrepareCommand.trim().length > SEALED_PREPARE_COMMAND_MAX) {
    return 'prepareCommandTooLong'
  }
  return null
}

const GIB = 1024 ** 3

/**
 * Les mémoires qu'on propose pour le pod d'un projet (#310) : des paliers ronds entre le
 * minimum et le plafond du namespace, et celle déjà réglée si elle n'en est pas un.
 */
export function podMemoryChoices(podMemory: { limit: number | null; max: number }): number[] {
  const steps = [0.5, 1, 2, 3, 4, 6, 8, 12, 16, 24, 32].map((gib) => gib * GIB).filter((bytes) => bytes >= POD_MEMORY_MIN && bytes <= podMemory.max)
  if (podMemory.limit !== null && !steps.includes(podMemory.limit)) steps.push(podMemory.limit)
  return steps.sort((a, b) => a - b)
}
