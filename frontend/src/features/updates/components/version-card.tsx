import { useTranslation } from 'react-i18next'
import { Code, type DefinitionItem, DefinitionList } from '@/shared/components'
import { Card, CardContent, CardHeader, CardTitle } from '@/shared/ui/card'
import { realSource, shortSha } from '../lib/revision'
import type { UpdateState } from '../model/types'

/** What is installed here and where updates come from — the facts every other
 *  message on the page is about. */
export function VersionCard({ state }: { state: UpdateState }) {
  const { t } = useTranslation()
  const sha = shortSha(state.current.sha)
  const source = realSource(state.source)

  const items: DefinitionItem[] = [
    { id: 'version', term: t('updates.facts.version'), description: `v${state.current.version}` },
    ...(sha
      ? [{ id: 'commit', term: t('updates.facts.commit'), description: <Code>{sha}</Code> }]
      : []),
    {
      id: 'repo',
      term: t('updates.facts.repo'),
      description: source ? (
        <Code wrap>{source.repo}</Code>
      ) : (
        <span className="text-muted-foreground">{t('updates.facts.noSource')}</span>
      ),
    },
    ...(source
      ? [
          {
            id: 'branch',
            term: t('updates.facts.branch'),
            description: <Code>{source.branch}</Code>,
          },
        ]
      : []),
  ]

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('updates.facts.heading')}</CardTitle>
      </CardHeader>
      <CardContent>
        <DefinitionList items={items} />
      </CardContent>
    </Card>
  )
}
