import { DownloadIcon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { ExportDataDialog } from './export-data-dialog'

/**
 * "Export all data", on the System tab's Configuration page: a download of
 * every project's sessions, assets, env files, ideas and automations plus the
 * installation's own data, with the choices in ExportDataDialog. It queries
 * nothing until the dialog opens, so the page around it loads as before.
 */
export function ExportDataCard() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('export.cardTitle')}</CardTitle>
        <CardDescription>{t('export.cardLead')}</CardDescription>
      </CardHeader>
      <CardContent>
        <Button type="button" variant="outline" onClick={() => setOpen(true)}>
          <DownloadIcon data-icon="inline-start" aria-hidden="true" />
          {t('export.open')}
        </Button>
        <ExportDataDialog open={open} onOpenChange={setOpen} />
      </CardContent>
    </Card>
  )
}
