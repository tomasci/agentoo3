import { CircleAlertIcon, DownloadIcon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatBytes } from '@/features/system'
import { Loading, toast } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Checkbox } from '@/shared/ui/checkbox'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/shared/ui/dialog'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from '@/shared/ui/field'
import { useExportSummary } from '../hooks/use-export-summary'
import {
  canExport,
  EXPORT_PARTS,
  type ExportPart,
  type ExportTotals,
  exportDownloadUrl,
  startDownload,
  totalsFor,
} from '../lib/export-request'

// Literal keys, so the i18n parity test can find every one in this folder.
const PART_LABEL: Record<ExportPart, string> = {
  sessions: 'export.parts.sessions',
  assets: 'export.parts.assets',
  envFiles: 'export.parts.envFiles',
  ideas: 'export.parts.ideas',
  automations: 'export.parts.automations',
  system: 'export.parts.system',
}

const PART_HINT: Record<ExportPart, string> = {
  sessions: 'export.parts.sessionsHint',
  assets: 'export.parts.assetsHint',
  envFiles: 'export.parts.envFilesHint',
  ideas: 'export.parts.ideasHint',
  automations: 'export.parts.automationsHint',
  system: 'export.parts.systemHint',
}

interface ExportDataDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * The choices behind "Export all data": which parts, from which projects.
 * Everything starts ticked — the button says "all" — and each part shows how
 * much the chosen projects hold of it, so leaving out the large one (assets,
 * nearly always) is a decision made with the number in view.
 *
 * Nothing is fetched or built here: Export hands GET /api/export's URL to the
 * browser, which downloads the archive while the server builds it.
 */
export function ExportDataDialog({ open, onOpenChange }: ExportDataDialogProps) {
  const { t } = useTranslation()
  const summary = useExportSummary(open)
  const projects = summary.data?.projects ?? []

  const [parts, setParts] = useState<Set<ExportPart>>(() => new Set(EXPORT_PARTS))
  // Project ids the reader has *un*ticked, rather than the ones ticked: a
  // project that appears while the dialog is open (or once the list loads) is
  // then included, which is what an "all data" export should do by default.
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set())

  useEffect(() => {
    if (!open) return
    setParts(new Set(EXPORT_PARTS))
    setExcluded(new Set())
  }, [open])

  const known = summary.isSuccess
  const projectIds = known
    ? new Set(projects.filter((p) => !excluded.has(p.id)).map((p) => p.id))
    : null
  const selection = { parts, projectIds }
  const totals = totalsFor(projects, projectIds)
  const ready = canExport(selection)

  const togglePart = (part: ExportPart, on: boolean) =>
    setParts((current) => {
      const next = new Set(current)
      if (on) next.add(part)
      else next.delete(part)
      return next
    })

  const toggleProject = (id: string, on: boolean) =>
    setExcluded((current) => {
      const next = new Set(current)
      if (on) next.delete(id)
      else next.add(id)
      return next
    })

  const submit = () => {
    if (!ready) return
    startDownload(
      exportDownloadUrl(
        selection,
        projects.map((p) => p.id),
      ),
    )
    onOpenChange(false)
    toast.add({
      title: t('export.started'),
      description: t('export.startedHint'),
      type: 'success',
    })
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t('export.dialogTitle')}</DialogTitle>
          <DialogDescription>{t('export.dialogLead')}</DialogDescription>
        </DialogHeader>

        <FieldSet>
          <FieldLegend variant="label">{t('export.includeLegend')}</FieldLegend>
          <FieldGroup className="gap-3">
            {EXPORT_PARTS.map((part) => (
              <Field key={part} orientation="horizontal" className="items-start">
                <Checkbox
                  id={`export-part-${part}`}
                  checked={parts.has(part)}
                  onCheckedChange={(checked) => togglePart(part, checked)}
                />
                <FieldContent>
                  <FieldLabel htmlFor={`export-part-${part}`}>{t(PART_LABEL[part])}</FieldLabel>
                  <FieldDescription>{t(PART_HINT[part])}</FieldDescription>
                </FieldContent>
                {known && part !== 'system' && (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {countLabel(t, part, totals)}
                  </span>
                )}
              </Field>
            ))}
          </FieldGroup>
        </FieldSet>

        <FieldSet>
          <div className="flex items-center justify-between gap-2">
            <FieldLegend variant="label" className="mb-0">
              {t('export.projectsLegend')}
            </FieldLegend>
            {known && projects.length > 0 && (
              <div className="flex items-center gap-1">
                <span className="mr-1 text-xs text-muted-foreground tabular-nums">
                  {t('export.projectsSelected', {
                    selected: projectIds?.size ?? 0,
                    total: projects.length,
                  })}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setExcluded(new Set())}
                >
                  {t('export.selectAll')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setExcluded(new Set(projects.map((p) => p.id)))}
                >
                  {t('export.selectNone')}
                </Button>
              </div>
            )}
          </div>

          {summary.isPending && <Loading label={t('export.loadingProjects')} />}
          {summary.isError && (
            <Alert>
              <CircleAlertIcon />
              <AlertDescription>{t('export.summaryFailed')}</AlertDescription>
            </Alert>
          )}
          {known && projects.length === 0 && (
            <p className="text-sm text-muted-foreground">{t('export.noProjects')}</p>
          )}
          {known && projects.length > 0 && (
            <div className="max-h-56 overflow-y-auto rounded-lg border p-2">
              <FieldGroup className="gap-2">
                {projects.map((project) => (
                  <Field key={project.id} orientation="horizontal" className="items-center">
                    <Checkbox
                      id={`export-project-${project.id}`}
                      checked={!excluded.has(project.id)}
                      onCheckedChange={(checked) => toggleProject(project.id, checked)}
                    />
                    <FieldLabel
                      htmlFor={`export-project-${project.id}`}
                      className="min-w-0 flex-1 truncate font-normal"
                    >
                      {project.name}
                    </FieldLabel>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {t('export.projectDetail', {
                        sessions: t('export.counts.sessions', { count: project.sessions }),
                        size: formatBytes(project.assets.bytes),
                      })}
                    </span>
                  </Field>
                ))}
              </FieldGroup>
            </div>
          )}
        </FieldSet>

        {!ready && (
          <p className="text-sm text-muted-foreground" role="status">
            {t('export.nothingSelected')}
          </p>
        )}

        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" />}>
            {t('common.cancel')}
          </DialogClose>
          <Button type="button" onClick={submit} disabled={!ready}>
            <DownloadIcon data-icon="inline-start" aria-hidden="true" />
            {t('export.submit')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type TFunction = ReturnType<typeof useTranslation>['t']

/** The count beside one part, over the projects currently ticked. */
function countLabel(t: TFunction, part: Exclude<ExportPart, 'system'>, totals: ExportTotals) {
  switch (part) {
    case 'sessions':
      return t('export.counts.sessions', { count: totals.sessions })
    case 'assets':
      return t('export.counts.assets', {
        count: totals.assetCount,
        size: formatBytes(totals.assetBytes),
      })
    case 'envFiles':
      return t('export.counts.envFiles', { count: totals.envFiles })
    case 'ideas':
      return t('export.counts.ideas', { count: totals.ideas })
    case 'automations':
      return t('export.counts.automations', { count: totals.automations })
  }
}
