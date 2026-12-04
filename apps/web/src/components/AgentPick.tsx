import { agentKindSchema, type AgentKind } from '@solera/protocol'
import { ChoiceList, SegmentedControl, Select } from '@solera/ui'
import { AGENT_LABELS, AGENT_META, AgentIcon } from './AgentIcon'

/**
 * Le choix d'un CLI, partout où il se fait : les mêmes CLI, dans le même ordre, avec
 * leur icône et leur nom. La forme suit la place :
 * - `segments` (par défaut), une rangée qui tient en largeur : réglages du projet,
 *   éditeur d'action ;
 * - `list`, une liste avec l'éditeur sous chaque nom : réglages du compte ;
 * - `select`, une liste déroulante, dans un dialogue où la place manque.
 */
export function AgentPick({
  agent,
  onChange,
  label,
  as = 'segments',
  className,
}: {
  agent: AgentKind
  onChange: (agent: AgentKind) => void
  label: string
  as?: 'segments' | 'list' | 'select'
  /** Les segments et la liste déroulante ; la liste prend toute la largeur, sans réglage. */
  className?: string
}) {
  if (as === 'list') {
    const options = agentKindSchema.options.map((value) => ({
      value,
      label: AGENT_LABELS[value],
      hint: AGENT_META[value].vendor,
      icon: <AgentIcon agent={value} size={16} />,
    }))
    return <ChoiceList label={label} value={agent} options={options} onChange={onChange} />
  }
  if (as === 'select') {
    const options = agentKindSchema.options.map((value) => ({
      value,
      label: AGENT_LABELS[value],
      icon: <AgentIcon agent={value} size={16} />,
    }))
    return <Select label={label} value={agent} options={options} onChange={onChange} className={className} />
  }
  return (
    <SegmentedControl<AgentKind>
      label={label}
      value={agent}
      className={className}
      segments={agentKindSchema.options.map((value) => ({
        value,
        label: AGENT_LABELS[value],
        icon: <AgentIcon agent={value} size={14} />,
      }))}
      onChange={onChange}
    />
  )
}
