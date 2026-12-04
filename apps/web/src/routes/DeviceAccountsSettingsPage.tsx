import { IdCard, KeyRound, LogOut, Pencil, Plus, Smartphone, Trash2 } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import {
  Badge,
  Banner,
  Button,
  Card,
  CardBody,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  Field,
} from '@solera/ui'
import { DeviceCodeSteps } from '../components/settings/LoginSteps'
import { ListHeading, SectionHeader } from '../components/settings/SectionHeader'
import { ApiRequestError } from '../lib/api'
import { formatTimestamp } from '../lib/format'
import { useTranslate } from '../lib/i18n'
import {
  useCreateDeviceAccount,
  useDeleteDeviceAccount,
  useDeviceAccounts,
  useDeviceLoginStatus,
  useRenameDeviceAccount,
  useStartDeviceLogin,
  useStopDeviceLogin,
  type DeviceAccount,
  type DeviceAccountAgent,
} from '../lib/device-accounts'

/**
 * Comptes Codex ou Grok supplémentaires du compte Solera : une page pour les deux CLI.
 *
 * Un compte naît vide, avec un nom, puis se connecte : par code d'appareil pour un
 * abonnement (ChatGPT pour Codex ; SuperGrok, X Premium pour Grok), par clé API sinon.
 * C'est le CLI qui mène la connexion dans le home du compte ; l'écran montre le code à
 * saisir et attend qu'il dise que c'est fait. Rien de secret ne revient ici : au mieux
 * un courriel et un forfait.
 */

/** Préfixe des libellés de chaque CLI : les textes diffèrent, la page non. */
const PREFIX = { codex: 'codexAccounts', grok: 'grokAccounts' } as const

/** La ligne « courriel · forfait » d'un compte connecté par abonnement. */
function identityOf(t: ReturnType<typeof useTranslate>, account: DeviceAccount): string {
  if ('planType' in account) {
    return t('codexAccounts.identity.chatgpt', { email: account.email ?? '?', plan: account.planType ?? '?' })
  }
  return t('grokAccounts.identity.grok', { email: account.email ?? '?', plan: account.plan ?? '?' })
}

const errorOf = (error: unknown): string | null =>
  error instanceof ApiRequestError ? error.message : null

/** `bare` : rendue dans l'onglet du CLI de la section Agents, qui porte déjà l'en-tête. */
export function DeviceAccountsSettingsPage({ agent, bare = false }: { agent: DeviceAccountAgent; bare?: boolean }) {
  const t = useTranslate()
  const { data } = useDeviceAccounts(agent)
  const create = useCreateDeviceAccount(agent)

  const [adding, setAdding] = useState(false)
  const [label, setLabel] = useState('')

  const openForm = () => {
    setLabel('')
    create.reset()
    setAdding(true)
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    create.mutate({ label: label.trim() }, { onSuccess: () => setAdding(false) })
  }

  const accounts = data?.accounts ?? []
  const addButton = (
    <Button size="sm" icon={<Plus size={14} />} disabled={adding} onClick={openForm}>
      {t(`${PREFIX[agent]}.create.open`)}
    </Button>
  )

  return (
    <div className="flex flex-col gap-4">
      {bare ? null : (
        <SectionHeader
          description={t(`${PREFIX[agent]}.section.description`)}
        />
      )}

      <Banner tone="info">{t(`${PREFIX[agent]}.banner`)}</Banner>

      <section className="flex flex-col gap-2">
        <ListHeading
          title={t(`${PREFIX[agent]}.existing.title`)}
          count={accounts.length}
          action={accounts.length > 0 ? addButton : null}
        />

        {adding ? (
          <Card>
            <CardHeader title={t(`${PREFIX[agent]}.create.title`)} icon={<IdCard size={16} />} />
            <CardBody>
              <form onSubmit={submit} className="flex flex-col gap-4">
                <Field
                  label={t(`${PREFIX[agent]}.label.label`)}
                  hint={t(`${PREFIX[agent]}.label.hint`)}
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  maxLength={60}
                  autoFocus
                  required
                />
                {errorOf(create.error) ? <Banner>{errorOf(create.error)}</Banner> : null}
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="submit" disabled={create.isPending}>
                    {create.isPending ? t(`${PREFIX[agent]}.create.pending`) : t(`${PREFIX[agent]}.create.action`)}
                  </Button>
                  <Button type="button" variant="ghost" onClick={() => setAdding(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </form>
            </CardBody>
          </Card>
        ) : null}

        {accounts.length === 0 ? (
          adding ? null : (
            <EmptyState
              icon={<IdCard size={22} />}
              title={t(`${PREFIX[agent]}.empty.title`)}
              description={t(`${PREFIX[agent]}.empty.description`)}
              action={addButton}
            />
          )
        ) : (
          accounts.map((account) => <AccountCard key={account.id} agent={agent} account={account} />)
        )}
      </section>
    </div>
  )
}

function AccountCard({ agent, account }: { agent: DeviceAccountAgent; account: DeviceAccount }) {
  const t = useTranslate()
  const rename = useRenameDeviceAccount(agent)
  const remove = useDeleteDeviceAccount(agent)
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [label, setLabel] = useState(account.label)

  const openEdit = () => {
    setLabel(account.label)
    rename.reset()
    setEditing(true)
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    rename.mutate({ id: account.id, label: label.trim() }, { onSuccess: () => setEditing(false) })
  }

  return (
    <Card>
      {editing ? (
        <>
          <CardHeader title={t(`${PREFIX[agent]}.edit.title`, { label: account.label })} icon={<Pencil size={16} />} />
          <CardBody>
            <form onSubmit={submit} className="flex flex-col gap-4">
              <Field
                label={t(`${PREFIX[agent]}.label.label`)}
                value={label}
                onChange={(event) => setLabel(event.target.value)}
                maxLength={60}
                autoFocus
                required
              />
              {errorOf(rename.error) ? <Banner>{errorOf(rename.error)}</Banner> : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={rename.isPending || label.trim() === account.label}>
                  {rename.isPending ? t(`${PREFIX[agent]}.edit.pending`) : t(`${PREFIX[agent]}.edit.action`)}
                </Button>
                <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
                  {t('common.cancel')}
                </Button>
              </div>
            </form>
          </CardBody>
        </>
      ) : (
        <CardBody className="flex flex-col gap-3">
          {/* Les boutons passent sous le nom au téléphone plutôt que de l'écraser. */}
          <div className="flex flex-wrap items-start gap-3">
            <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{account.label}</span>
                {account.status === 'ready' ? (
                  <Badge tone="positive">{t(`${PREFIX[agent]}.status.ready`)}</Badge>
                ) : (
                  <Badge>{t(`${PREFIX[agent]}.status.pending`)}</Badge>
                )}
              </span>
              {account.status === 'ready' ? (
                <p className="text-meta text-ink-faint">
                  {account.authMode === 'apiKey'
                    ? t(`${PREFIX[agent]}.identity.apiKey`)
                    : identityOf(t, account)}
                </p>
              ) : null}
              <p className="text-meta text-ink-faint">
                {t(`${PREFIX[agent]}.updatedAt`, { date: formatTimestamp(account.updatedAt) })}
              </p>
            </div>
            <Button size="sm" variant="ghost" icon={<Pencil size={14} />} onClick={openEdit}>
              {t(`${PREFIX[agent]}.action.edit`)}
            </Button>
            <Button size="sm" variant="danger" icon={<Trash2 size={14} />} onClick={() => setConfirming(true)}>
              {t(`${PREFIX[agent]}.action.delete`)}
            </Button>
          </div>

          <LoginControls agent={agent} account={account} />
        </CardBody>
      )}

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t(`${PREFIX[agent]}.delete.title`, { label: account.label })}
        confirmLabel={t(`${PREFIX[agent]}.delete.confirm`)}
        tone="critical"
        busy={remove.isPending}
        onConfirm={() => remove.mutate(account.id)}
      >
        {t(`${PREFIX[agent]}.delete.body`)}
      </ConfirmDialog>
    </Card>
  )
}

/**
 * La connexion du compte, sous sa carte : les deux voies tant qu'il n'est pas
 * connecté, le code à saisir pendant l'attente, la déconnexion une fois prêt.
 */
function LoginControls({ agent, account }: { agent: DeviceAccountAgent; account: DeviceAccount }) {
  const t = useTranslate()
  const { data: status } = useDeviceLoginStatus(agent, account.id, account.status === 'pending')
  const start = useStartDeviceLogin(agent, account.id)
  const stop = useStopDeviceLogin(agent, account.id)
  const [keyForm, setKeyForm] = useState(false)
  const [apiKey, setApiKey] = useState('')

  const submitKey = (event: FormEvent) => {
    event.preventDefault()
    start.mutate({ type: 'apiKey', apiKey: apiKey.trim() }, { onSuccess: () => { setKeyForm(false); setApiKey('') } })
  }

  const failure = errorOf(start.error) ?? errorOf(stop.error) ?? (status?.state === 'failed' ? status.error : null)

  if (status?.state === 'pending') {
    return (
      <div className="border-t border-line pt-3">
        <DeviceCodeSteps
          agent={agent}
          userCode={status.userCode}
          verificationUrl={status.verificationUrl}
          cancelling={stop.isPending}
          onCancel={() => stop.mutate()}
        />
      </div>
    )
  }

  if (account.status === 'ready') {
    return (
      <div className="flex flex-col gap-2 border-t border-line pt-3">
        {failure ? <Banner>{failure}</Banner> : null}
        <div>
          <Button size="sm" variant="ghost" icon={<LogOut size={14} />} disabled={stop.isPending} onClick={() => stop.mutate()}>
            {t(`${PREFIX[agent]}.action.logout`)}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3">
      {failure ? <Banner>{failure}</Banner> : null}
      {keyForm ? (
        <form onSubmit={submitKey} className="flex flex-col gap-3">
          <Field
            label={t(`${PREFIX[agent]}.apiKey.label`)}
            hint={t(`${PREFIX[agent]}.apiKey.hint`)}
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            autoFocus
            required
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" size="sm" disabled={start.isPending}>
              {start.isPending ? t(`${PREFIX[agent]}.apiKey.pending`) : t(`${PREFIX[agent]}.apiKey.action`)}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setKeyForm(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" icon={<Smartphone size={14} />} disabled={start.isPending} onClick={() => start.mutate({ type: 'deviceCode' })}>
            {start.isPending ? t(`${PREFIX[agent]}.device.pending`) : t(`${PREFIX[agent]}.device.action`)}
          </Button>
          <Button size="sm" variant="secondary" icon={<KeyRound size={14} />} onClick={() => setKeyForm(true)}>
            {t(`${PREFIX[agent]}.apiKey.open`)}
          </Button>
        </div>
      )}
      <p className="text-meta text-ink-faint">{t(`${PREFIX[agent]}.device.hint`)}</p>
    </div>
  )
}
