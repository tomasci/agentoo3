import { CheckIcon, XIcon } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Spinner } from '@/shared/ui/spinner'
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/shared/ui/table'
import { useJiraPermissions } from '../hooks/use-jira-actions'

const COLUMNS = ['browse', 'create', 'edit', 'transition', 'assign', 'comment'] as const

/** Spelled out, not built from the column, so every key is findable as written. */
const HEADINGS = {
  browse: 'jira.project.permission.browse',
  create: 'jira.project.permission.create',
  edit: 'jira.project.permission.edit',
  transition: 'jira.project.permission.transition',
  assign: 'jira.project.permission.assign',
  comment: 'jira.project.permission.comment',
} as const satisfies Record<(typeof COLUMNS)[number], string>

/**
 * What the connection's account may do in each of the project's Jira projects,
 * asked on a button press: the agent's changes run as that account, so a
 * project where it cannot comment is one where the agent's comments will be
 * refused, and this is where to find that out before a draft does.
 *
 * Checks the saved settings, not the form: the keys being typed have not been
 * saved yet, and the server only knows the stored ones.
 */
export function JiraPermissionsCheck({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const [asked, setAsked] = useState(false)
  const permissions = useJiraPermissions(projectId, asked)

  const check = () => {
    if (asked) void permissions.refetch()
    else setAsked(true)
  }

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={check}
        disabled={permissions.isFetching}
      >
        {permissions.isFetching && <Spinner data-icon="inline-start" />}
        {permissions.isFetching
          ? t('jira.project.permissionsChecking')
          : t('jira.project.permissionsCheck')}
      </Button>

      {permissions.isError && (
        <Alert variant="destructive">
          <AlertDescription>
            {apiErrorMessage(permissions.error, t('jira.project.permissionsFailed'))}
          </AlertDescription>
        </Alert>
      )}

      {permissions.data && (
        <div className="w-full overflow-x-auto">
          <Table>
            <TableCaption className="mt-2 text-left">
              {t('jira.project.permissionsCaption')}
            </TableCaption>
            <TableHeader>
              <TableRow>
                <TableHead>{t('jira.project.permissionsProject')}</TableHead>
                {COLUMNS.map((column) => (
                  <TableHead key={column}>{t(HEADINGS[column])}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {permissions.data.checks.map((check) => (
                <TableRow key={check.projectKey ?? '*'}>
                  <TableCell className="font-mono">
                    {check.projectKey ?? t('jira.project.permissionsAny')}
                  </TableCell>
                  {COLUMNS.map((column) => (
                    <TableCell key={column}>
                      {check[column] ? (
                        <CheckIcon
                          className="size-4 text-emerald-600 dark:text-emerald-400"
                          aria-label={t('jira.project.permissionsYes')}
                        />
                      ) : (
                        <XIcon
                          className="size-4 text-destructive"
                          aria-label={t('jira.project.permissionsNo')}
                        />
                      )}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  )
}
