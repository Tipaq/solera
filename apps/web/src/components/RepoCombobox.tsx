import { GitBranch, Globe, Lock } from 'lucide-react'
import { useEffect, useId, useState, type KeyboardEvent } from 'react'
import type { GitRepoDto } from '@solera/protocol'
import { useGitRepos } from '../lib/git-credentials'
import { useTranslate } from '../lib/i18n'
import { cx } from '@solera/ui'
import { SuggestList } from './SuggestList'

/**
 * Choix d'un dépôt à cloner.
 *
 * Le champ reste en saisie libre, et c'est le point : la liste n'est qu'un raccourci
 * pour les dépôts que les jetons GitHub et GitLab laissent voir. Une URL collée, d'une autre forge ou
 * d'un dépôt public quelconque, doit passer sans que rien ne s'y oppose.
 *
 * La liste ne s'ouvre donc pas quand ce qui est saisi ressemble déjà à une URL : celui
 * qui vient de coller une adresse n'a rien à choisir.
 */
export function RepoCombobox({
  value,
  onChange,
  onPick,
  hosts,
  hint,
}: {
  value: string
  onChange: (value: string) => void
  onPick: (repo: GitRepoDto) => void
  /** Les hôtes enregistrés dont la forge sait lister ses dépôts ; vide, pas de liste. */
  hosts: string[]
  hint?: string
}) {
  const t = useTranslate()
  const id = useId()

  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)

  const looksLikeUrl = /:\/\/|^[^\s/]+@[^\s/]+:/.test(value.trim())
  const listing = hosts.length > 0 && !looksLikeUrl
  const { repos, truncated, isFetching, dataKey } = useGitRepos(hosts, value.trim(), listing && open)

  // Une nouvelle liste rend l'index précédent arbitraire : il ne désigne plus le même
  // dépôt, et le laisser tel quel ferait valider une ligne que personne n'a visée.
  useEffect(() => setActive(0), [dataKey])

  const pick = (repo: GitRepoDto) => {
    onPick(repo)
    setOpen(false)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open || repos.length === 0) return

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActive((index) => (index + 1) % repos.length)
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActive((index) => (index - 1 + repos.length) % repos.length)
    } else if (event.key === 'Enter') {
      const repo = repos[active]
      // Sans dépôt visé, `Enter` doit soumettre le formulaire : ce qui est tapé est
      // peut-être une URL complète.
      if (repo) {
        event.preventDefault()
        pick(repo)
      }
    } else if (event.key === 'Escape') {
      setOpen(false)
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-ink-soft">
        {t('clone.repo.label')}
      </label>

      <div className="relative">
        <div
          className={cx(
            'tap-target flex items-center gap-2 rounded-md border border-line bg-sunken px-3',
            'transition-colors focus-within:border-accent hover:border-line-strong',
          )}
        >
          <GitBranch size={16} className="shrink-0 text-ink-faint" />
          <input
            id={id}
            role="combobox"
            aria-expanded={open && listing}
            aria-controls={`${id}-list`}
            aria-autocomplete="list"
            aria-activedescendant={open && listing && repos[active] ? `${id}-list-${active}` : undefined}
            value={value}
            onChange={(event) => {
              onChange(event.target.value)
              setOpen(true)
            }}
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onKeyDown={onKeyDown}
            placeholder={t('clone.repo.placeholder')}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            required
            className="min-w-0 flex-1 bg-transparent text-sm text-ink outline-none placeholder:text-ink-faint"
          />
        </div>

        {open && listing ? (
          <SuggestList
            id={`${id}-list`}
            items={repos}
            active={active}
            // L'URL et non le nom complet : `moi/site` peut exister sur deux forges.
            itemKey={(repo) => repo.cloneUrl}
            label={t('clone.repo.listAria')}
            empty={isFetching ? t('clone.repo.loading') : t('clone.repo.noMatch')}
            footer={truncated ? t('clone.repo.truncated') : null}
            className="absolute z-20 mt-1.5 w-full"
            onPick={pick}
            onHover={setActive}
          >
            {(repo) => (
              <>
                {repo.isPrivate ? (
                  <Lock size={14} className="shrink-0 text-ink-faint" />
                ) : (
                  <Globe size={14} className="shrink-0 text-ink-faint" />
                )}
                <span className="shrink-0 font-medium">{repo.name}</span>
                <span className="min-w-0 flex-1 truncate text-right text-xs text-ink-faint">
                  {repo.description ?? repo.fullName}
                </span>
              </>
            )}
          </SuggestList>
        ) : null}
      </div>

      {hint ? <p className="text-xs text-ink-faint">{hint}</p> : null}
    </div>
  )
}
