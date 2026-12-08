import { DownloadIcon, TriangleAlertIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Alert, AlertDescription, AlertTitle } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { INSTALL_COMMAND } from '../lib/commands'
import { TerminalCommand } from './terminal-command'

/** Starts an update, after the page has asked the reader to confirm it. */
export function UpdateNowButton({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation()
  return (
    <Button type="button" onClick={onClick}>
      <DownloadIcon data-icon="inline-start" />
      {t('updates.updateNow')}
    </Button>
  )
}

/**
 * What stands in for Update now on an install that cannot update itself: why,
 * and the one way that works everywhere. The command is the installer's
 * documented path (lib/commands.ts), never part of a translated string.
 */
export function UpdateUnsupported({ reason }: { reason: string | null }) {
  const { t } = useTranslation()
  return (
    <Alert>
      <TriangleAlertIcon />
      <AlertTitle>{t('updates.unsupported.title')}</AlertTitle>
      <AlertDescription className="flex flex-col gap-2">
        {reason && <span>{reason}</span>}
        <span>{t('updates.unsupported.terminal')}</span>
        <TerminalCommand command={INSTALL_COMMAND} />
      </AlertDescription>
    </Alert>
  )
}
