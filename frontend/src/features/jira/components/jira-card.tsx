import { zodResolver } from '@hookform/resolvers/zod'
import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { Controller, useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { Loading, toast } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Badge } from '@/shared/ui/badge'
import { Button, buttonVariants } from '@/shared/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/shared/ui/card'
import {
  Field,
  FieldContent,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
  FieldTitle,
} from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/shared/ui/select'
import { Spinner } from '@/shared/ui/spinner'
import { Switch } from '@/shared/ui/switch'
import { Textarea } from '@/shared/ui/textarea'
import {
  type ProjectJira,
  useDeleteProjectJira,
  useJiraConnections,
  useProjectJira,
  usePutProjectJira,
} from '../hooks/use-jira'
import { formatProjectKeys, isProjectKey, parseProjectKeys } from '../lib/project-keys'
import {
  type ProjectJiraFormValues,
  projectJiraFormSchema,
} from '../model/project-jira-form.schema'
import { JiraPermissionsCheck } from './jira-permissions-check'

const FIELD_ID = 'project-jira'

const toFormValues = (data: ProjectJira): ProjectJiraFormValues => ({
  connectionId: data.connectionId ?? '',
  projectKeys: formatProjectKeys(data.projectKeys),
  defaultJql: data.defaultJql ?? '',
  agentChanges: data.agentChanges,
  agentInstructions: data.agentInstructions ?? '',
})

/**
 * Which Jira this project uses, and how much of it: a connection (added once on
 * the Jira system page and shared by every project that picks it), the Jira
 * project keys whose tasks are offered, and an optional extra JQL filter. With
 * a connection chosen, the session composer's `+` offers "Jira task…".
 *
 * Also what the agent may do there: whether it may change Jira at all (within
 * the keys; the server holds it to them), the team's own instructions for that
 * work, and a check of what the connection's account is allowed to do.
 *
 * Follows `GitIdentityCard`'s shape — its own queries, its own loading and
 * error states, a form re-seeded from the server on load and after every save —
 * with Remove (DELETE) where that card has Clear. "None" in the select plus
 * Save does the same job as Remove for the connection but leaves nothing to
 * say about the keys and filter, so those fields only show once a connection is
 * picked.
 */
export function JiraCard({ projectId }: { projectId: string }) {
  const { t } = useTranslation()
  const projectJira = useProjectJira(projectId)
  const connections = useJiraConnections()
  const put = usePutProjectJira(projectId)
  const del = useDeleteProjectJira(projectId)
  const [serverError, setServerError] = useState<string | null>(null)

  const {
    control,
    register,
    handleSubmit,
    reset,
    watch,
    formState: { errors, isDirty, isValid },
  } = useForm<ProjectJiraFormValues>({
    resolver: zodResolver(projectJiraFormSchema),
    mode: 'onChange',
    // Never actually shown — the form only renders once the project's Jira has
    // loaded (below), same as `GitIdentityCard`'s identical comment.
    defaultValues: {
      connectionId: '',
      projectKeys: '',
      defaultJql: '',
      agentChanges: true,
      agentInstructions: '',
    },
  })

  // Re-seeds on first load and whenever the stored state changes from
  // elsewhere (a save here, or from a second tab).
  const stored = projectJira.data
  useEffect(() => {
    if (stored) reset(toFormValues(stored))
  }, [stored, reset])

  const save = (values: ProjectJiraFormValues) => {
    setServerError(null)
    put.mutate(
      {
        path: { id: projectId },
        body: {
          connectionId: values.connectionId || null,
          projectKeys: parseProjectKeys(values.projectKeys),
          defaultJql: values.defaultJql.trim() || null,
          agentChanges: values.agentChanges,
          agentInstructions: values.agentInstructions.trim() || null,
        },
      },
      {
        onSuccess: (next) => {
          reset(toFormValues(next))
          toast.add({ title: t('jira.project.saved'), type: 'success' })
        },
        onError: (e) => setServerError(apiErrorMessage(e, t('jira.project.saveFailed'))),
      },
    )
  }

  const remove = () => {
    setServerError(null)
    del.mutate(
      { path: { id: projectId } },
      {
        onSuccess: () => toast.add({ title: t('jira.project.removed'), type: 'success' }),
        onError: (e) => setServerError(apiErrorMessage(e, t('jira.project.removeFailed'))),
      },
    )
  }

  const busy = put.isPending || del.isPending
  const list = connections.data?.connections ?? []
  const pending = projectJira.isPending || connections.isPending
  const loadError = projectJira.isError ? projectJira.error : connections.error

  const selectedId = watch('connectionId')
  const keys = parseProjectKeys(watch('projectKeys'))
  const options = [
    { value: '', label: t('jira.project.none') },
    ...list.map((c) => ({ value: c.id, label: `${c.name} — ${c.baseUrl}` })),
  ]

  const keysError = errors.projectKeys?.message ? t(errors.projectKeys.message) : undefined
  const jqlError = errors.defaultJql?.message ? t(errors.defaultJql.message) : undefined
  const instructionsError = errors.agentInstructions?.message
    ? t(errors.agentInstructions.message)
    : undefined

  const showForm =
    !pending &&
    !loadError &&
    stored !== undefined &&
    (list.length > 0 || stored.connectionId !== null)

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('jira.project.heading')}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <p className="text-xs text-muted-foreground">{t('jira.project.explain')}</p>

        {Boolean(loadError) && (
          <Alert variant="destructive">
            <AlertDescription>
              {apiErrorMessage(loadError, t('jira.project.loadFailed'))}
            </AlertDescription>
          </Alert>
        )}
        {pending && !loadError && <Loading label={t('common.loading')} />}

        {/* No connection exists to pick, and none is already in use: the only
            useful thing to say is where to make one. */}
        {!pending && !loadError && list.length === 0 && !stored?.connectionId && (
          <div className="flex flex-col items-start gap-2">
            <p className="text-sm text-muted-foreground">{t('jira.project.noConnections')}</p>
            <Link to="/jira" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              {t('jira.project.openJira')}
            </Link>
          </div>
        )}

        {showForm && stored && (
          <form onSubmit={handleSubmit(save)} noValidate className="flex flex-col gap-4">
            {stored.connection && (
              <p className="text-sm break-words">
                {stored.connection.accountName
                  ? t('jira.project.connectedAs', {
                      name: stored.connection.accountName,
                      site: stored.connection.baseUrl,
                    })
                  : t('jira.project.connectedTo', { site: stored.connection.baseUrl })}
              </p>
            )}
            {stored.connection?.lastError && (
              <Alert variant="destructive">
                <AlertDescription className="flex flex-col items-start gap-2 wrap-anywhere">
                  <span>
                    {t('jira.project.connectionProblem', { error: stored.connection.lastError })}
                  </span>
                  <Link to="/jira" className="underline underline-offset-4">
                    {t('jira.project.openJira')}
                  </Link>
                </AlertDescription>
              </Alert>
            )}

            <FieldGroup>
              <Field>
                <FieldLabel htmlFor={`${FIELD_ID}-connection`}>
                  {t('jira.project.connection')}
                </FieldLabel>
                <Controller
                  control={control}
                  name="connectionId"
                  render={({ field }) => (
                    <Select
                      items={options}
                      value={field.value}
                      onValueChange={(next) => field.onChange(next ?? '')}
                      disabled={busy}
                    >
                      {/* Names and sites run long; a bounded, shrinkable width
                          with an ellipsis for what still overflows. */}
                      <SelectTrigger id={`${FIELD_ID}-connection`} className="min-w-0 max-w-md">
                        <SelectValue className="min-w-0 truncate" />
                      </SelectTrigger>
                      <SelectContent>
                        {options.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            <span className="min-w-0 flex-1 truncate" title={option.label}>
                              {option.label}
                            </span>
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                />
              </Field>

              {selectedId !== '' && (
                <>
                  <Field data-invalid={keysError ? true : undefined}>
                    <FieldLabel htmlFor={`${FIELD_ID}-keys`}>{t('jira.project.keys')}</FieldLabel>
                    {/* `uppercase` is the display of what is typed; the parsed
                        list below is what is actually saved (see
                        `parseProjectKeys`). Both are live, so a key that will
                        not be accepted shows as such before Save. */}
                    <Input
                      id={`${FIELD_ID}-keys`}
                      className="font-mono uppercase"
                      autoComplete="off"
                      autoCapitalize="characters"
                      spellCheck={false}
                      placeholder="AB, PLAT"
                      aria-invalid={Boolean(keysError)}
                      {...register('projectKeys')}
                    />
                    {keys.length > 0 && (
                      <ul
                        className="flex flex-wrap gap-1.5"
                        aria-label={t('jira.project.keysParsed')}
                      >
                        {keys.map((key) => (
                          <li key={key}>
                            <Badge
                              variant={isProjectKey(key) ? 'secondary' : 'destructive'}
                              className="font-mono"
                            >
                              {key}
                            </Badge>
                          </li>
                        ))}
                      </ul>
                    )}
                    {keysError && <FieldError>{keysError}</FieldError>}
                    <FieldDescription>{t('jira.project.keysHint')}</FieldDescription>
                  </Field>

                  <Field data-invalid={jqlError ? true : undefined}>
                    <FieldLabel htmlFor={`${FIELD_ID}-jql`}>{t('jira.project.jql')}</FieldLabel>
                    <Textarea
                      id={`${FIELD_ID}-jql`}
                      className="font-mono"
                      rows={3}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder='labels = "backend" AND statusCategory != Done'
                      aria-invalid={Boolean(jqlError)}
                      {...register('defaultJql')}
                    />
                    {jqlError && <FieldError>{jqlError}</FieldError>}
                    <FieldDescription>{t('jira.project.jqlHint')}</FieldDescription>
                  </Field>

                  <FieldSeparator />
                  <FieldTitle>{t('jira.project.agentHeading')}</FieldTitle>

                  <Field orientation="horizontal">
                    <FieldContent>
                      <FieldLabel htmlFor={`${FIELD_ID}-agent-changes`}>
                        {t('jira.project.agentChanges')}
                      </FieldLabel>
                      <FieldDescription id={`${FIELD_ID}-agent-changes-hint`}>
                        {t('jira.project.agentChangesHint')}
                      </FieldDescription>
                    </FieldContent>
                    <Controller
                      control={control}
                      name="agentChanges"
                      render={({ field }) => (
                        <Switch
                          id={`${FIELD_ID}-agent-changes`}
                          aria-describedby={`${FIELD_ID}-agent-changes-hint`}
                          checked={field.value}
                          disabled={busy}
                          onCheckedChange={(checked) => field.onChange(checked)}
                        />
                      )}
                    />
                  </Field>

                  <Field data-invalid={instructionsError ? true : undefined}>
                    <FieldLabel htmlFor={`${FIELD_ID}-agent-instructions`}>
                      {t('jira.project.agentInstructions')}
                    </FieldLabel>
                    <Textarea
                      id={`${FIELD_ID}-agent-instructions`}
                      rows={4}
                      placeholder={t('jira.project.agentInstructionsPlaceholder')}
                      aria-invalid={Boolean(instructionsError)}
                      {...register('agentInstructions')}
                    />
                    {instructionsError && <FieldError>{instructionsError}</FieldError>}
                    <FieldDescription>{t('jira.project.agentInstructionsHint')}</FieldDescription>
                  </Field>

                  {/* Against what is saved: hidden while the connection itself
                      is a change not saved yet. */}
                  {stored.connectionId === selectedId && (
                    <JiraPermissionsCheck projectId={projectId} />
                  )}
                </>
              )}
            </FieldGroup>

            {serverError && (
              <Alert variant="destructive">
                <AlertDescription>{serverError}</AlertDescription>
              </Alert>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" disabled={busy || !isDirty || !isValid}>
                {put.isPending && <Spinner data-icon="inline-start" />}
                {t('common.save')}
              </Button>
              {stored.connectionId && (
                <Button type="button" variant="outline" disabled={busy} onClick={remove}>
                  {del.isPending && <Spinner data-icon="inline-start" />}
                  {t('jira.project.remove')}
                </Button>
              )}
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  )
}
