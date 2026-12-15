import { useEffect, useState, type ReactNode } from 'react'
import { agentKindSchema, type AgentKind } from '@solera/protocol'
import { Tabs } from '@solera/ui'
import { AGENT_LABELS, AgentIcon } from '../components/AgentIcon'
import { AgentLoginDialog } from '../components/settings/AgentLoginDialog'
import { AgentAuthCard, AgentInstallCard, CredentialMaskingCard } from '../components/settings/AgentPanels'
import { AgentModelCard, SharedModelCard } from '../components/settings/LayeredSettings'
import { ListHeading, SectionHeader } from '../components/settings/SectionHeader'
import { GUIDED_LOGIN } from '../lib/agent-login'
import { useAgentAuth, useAgentAvailability, useRefreshAgentAuth } from '../lib/agents'
import { useAppSettings, useUpdateAppSettings } from '../lib/app-settings'
import { useTranslate } from '../lib/i18n'
import { useCurrentUser } from '../lib/session'
import { useSettingsDialog } from '../lib/settings-dialog'
import { ClaudeAccountsSettingsPage } from './ClaudeAccountsSettingsPage'
import { DeviceAccountsSettingsPage } from './DeviceAccountsSettingsPage'

/** Les CLI qui savent emprunter un autre abonnement ; opencode n'en a pas. */
const EXTRA_ACCOUNTS: Partial<Record<AgentKind, () => ReactNode>> = {
  claude: () => <ClaudeAccountsSettingsPage bare />,
  codex: () => <DeviceAccountsSettingsPage agent="codex" bare />,
  grok: () => <DeviceAccountsSettingsPage agent="grok" bare />,
}

/**
 * Agents : tout ce qui tient à un CLI, un onglet par CLI. « Modèles par défaut » et
 * « Abonnements » étaient deux sections pour le même objet, et l'installation comme la
 * connexion n'avaient pas d'écran : on réglait le modèle d'un CLI sans savoir s'il était
 * là, ni connecté.
 *
 * L'ordre de l'onglet suit celui des questions : est-il installé, est-il connecté,
 * quels comptes peut-il emprunter, avec quoi s'ouvre-t-il. L'envoi pendant un tour vaut
 * pour tous les CLI : il reste sous les onglets, une seule fois.
 */
export function AgentsSettingsPage() {
  const t = useTranslate()
  const { agent: requested } = useSettingsDialog()
  const [agent, setAgent] = useState<AgentKind>(requested ?? 'claude')
  // Une demande arrivée modale ouverte (`openSettings('agents', 'codex')` depuis la
  // palette, par exemple) change l'onglet sans remonter la section.
  useEffect(() => {
    if (requested) setAgent(requested)
  }, [requested])

  return (
    <div className="flex flex-col gap-4">
      <SectionHeader description={t('settings.agents.description')} />
      <Tabs
        label={t('settings.agents.title')}
        value={agent}
        onChange={setAgent}
        tabs={agentKindSchema.options.map((value) => ({ value, label: AGENT_LABELS[value], icon: <AgentIcon agent={value} size={14} /> }))}
      />
      <AgentTab key={agent} agent={agent} />
      <SharedModelCard />
    </div>
  )
}

function AgentTab({ agent }: { agent: AgentKind }) {
  const t = useTranslate()
  const availability = useAgentAvailability()
  const auth = useAgentAuth()
  const refresh = useRefreshAgentAuth()
  const entry = availability.data?.agents.find((item) => item.agent === agent)
  // La connexion propre du CLI : celle des comptes supplémentaires se lit sur leur carte.
  const own = auth.data ? (auth.data.entries.find((item) => item.agent === agent && item.account === null) ?? null) : undefined
  const accounts = EXTRA_ACCOUNTS[agent]
  // La connexion du CLI vaut pour toute l'instance : seul l'administrateur la mène d'ici.
  // Claude se connecte par ses comptes de Solera : sa connexion du terminal n'a plus de
  // carte, une ligne sous les comptes dit seulement qu'elle sert encore aux fils d'avant.
  const { data: me } = useCurrentUser()
  const guided = GUIDED_LOGIN.has(agent)
  const canSignIn = guided && me?.isAdmin === true
  const [signingIn, setSigningIn] = useState(false)
  const settings = useAppSettings()
  const updateSettings = useUpdateAppSettings()

  return (
    <div className="flex flex-col gap-6">
      <AgentInstallCard entry={entry} />
      {agent === 'claude' ? null : (
        <AgentAuthCard
          agent={agent}
          entry={entry}
          auth={own}
          error={auth.isError || refresh.isError}
          checking={refresh.isPending || auth.isFetching}
          onCheck={() => refresh.mutate()}
          onSignIn={canSignIn ? () => setSigningIn(true) : undefined}
          signInReserved={guided && !canSignIn}
        />
      )}
      {canSignIn && agent !== 'opencode' && agent !== 'claude' ? (
        <AgentLoginDialog agent={agent} entry={entry} open={signingIn} onClose={() => setSigningIn(false)} />
      ) : null}
      {accounts ? (
        <section className="flex flex-col gap-2">
          <ListHeading title={t(agent === 'claude' ? 'settings.agents.accounts.claude' : 'settings.agents.accounts.title')} />
          {accounts()}
          {agent === 'claude' && own?.status === 'ready' ? (
            <p className="text-xs text-ink-faint">
              {t('settings.agents.terminal.note', { identity: own.identity ?? t('composer.account.cli') })}
            </p>
          ) : null}
        </section>
      ) : null}
      <CredentialMaskingCard
        agent={agent}
        checked={settings.data?.credentialMasking[agent]}
        onCheckedChange={(checked) => updateSettings.mutate({ credentialMasking: { [agent]: checked } })}
        disabled={me?.isAdmin !== true || updateSettings.isPending}
        error={updateSettings.isError}
      />
      <AgentModelCard agent={agent} />
    </div>
  )
}
