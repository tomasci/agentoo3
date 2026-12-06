import { Trans, useTranslation } from 'react-i18next'
import { Code } from '@/shared/components'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'

// `Code` wants its text as children, and `Trans` supplies them from the
// translation, so the element it is handed carries an empty placeholder.
const COMMAND = <Code>{''}</Code>

/**
 * A short, static reminder of how the bot is used once it is connected. The
 * commands themselves are the same in every language and stay verbatim in the
 * translations; only the sentences around them change.
 */
export function HowToUseCard() {
  const { t } = useTranslation()

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('telegram.howTo.heading')}</CardTitle>
        <CardDescription>{t('telegram.howTo.lead')}</CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="list-disc space-y-2 pl-5 text-sm">
          <li>
            <Trans i18nKey="telegram.howTo.new" components={{ cmd: COMMAND }} />
          </li>
          <li>
            <Trans i18nKey="telegram.howTo.sessions" components={{ cmd: COMMAND }} />
          </li>
          <li>{t('telegram.howTo.autoLink')}</li>
          <li>{t('telegram.howTo.topic')}</li>
          <li>{t('telegram.howTo.stop')}</li>
          <li>
            <Trans i18nKey="telegram.howTo.mode" components={{ cmd: COMMAND }} />
          </li>
          <li>
            <Trans i18nKey="telegram.howTo.app" components={{ cmd: COMMAND }} />
          </li>
        </ul>
      </CardContent>
    </Card>
  )
}
