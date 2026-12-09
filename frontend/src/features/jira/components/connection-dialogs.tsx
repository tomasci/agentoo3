import { zodResolver } from '@hookform/resolvers/zod'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { toast } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/shared/ui/dialog'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Spinner } from '@/shared/ui/spinner'
import { type JiraConnection, useUpdateJiraConnection } from '../hooks/use-jira'
import {
  type EditConnectionFormValues,
  editConnectionFormSchema,
  type ReplaceTokenFormValues,
  replaceTokenFormSchema,
} from '../model/connection-form.schema'

/**
 * Name, site and email of a connection. Only what actually changed is sent:
 * the API refuses an empty update, and a field left alone should not be
 * re-submitted — a changed site or email makes the server check the stored
 * token against it again, which an untouched one has no reason to. The token
 * is not here at all; it has its own dialog (`ReplaceTokenDialog`).
 *
 * The form lives inside `DialogContent`, which only exists while the dialog is
 * open, so closing it throws its state away and the next open starts from the
 * connection as it is then.
 */
function EditConnectionForm({
  connection,
  onClose,
}: {
  connection: JiraConnection
  onClose: () => void
}) {
  const { t } = useTranslation()
  const update = useUpdateJiraConnection()
  const [serverError, setServerError] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    formState: { errors, isDirty },
  } = useForm<EditConnectionFormValues>({
    resolver: zodResolver(editConnectionFormSchema),
    defaultValues: {
      name: connection.name,
      baseUrl: connection.baseUrl,
      email: connection.email,
    },
  })

  const submit = (values: EditConnectionFormValues) => {
    const body = {
      ...(values.name !== connection.name ? { name: values.name } : {}),
      ...(values.baseUrl !== connection.baseUrl ? { baseUrl: values.baseUrl } : {}),
      ...(values.email !== connection.email ? { email: values.email } : {}),
    }
    if (Object.keys(body).length === 0) {
      onClose()
      return
    }
    setServerError(null)
    update.mutate(
      { path: { id: connection.id }, body },
      {
        onSuccess: () => {
          toast.add({ title: t('jira.connection.saved'), type: 'success' })
          onClose()
        },
        onError: (e) => setServerError(apiErrorMessage(e, t('jira.connection.saveFailed'))),
      },
    )
  }

  const fieldError = (message?: string) => (message ? t(message) : undefined)
  const nameError = fieldError(errors.name?.message)
  const baseUrlError = fieldError(errors.baseUrl?.message)
  const emailError = fieldError(errors.email?.message)
  const id = `jira-edit-${connection.id}`

  return (
    <form onSubmit={handleSubmit(submit)} noValidate className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>{t('jira.connection.editTitle')}</DialogTitle>
        <DialogDescription>{t('jira.connection.editLead')}</DialogDescription>
      </DialogHeader>

      <FieldGroup>
        <Field data-invalid={nameError ? true : undefined}>
          <FieldLabel htmlFor={`${id}-name`}>{t('jira.fields.name')}</FieldLabel>
          <Input
            id={`${id}-name`}
            autoComplete="off"
            aria-invalid={Boolean(nameError)}
            {...register('name')}
          />
          {nameError && <FieldError>{nameError}</FieldError>}
        </Field>
        <Field data-invalid={baseUrlError ? true : undefined}>
          <FieldLabel htmlFor={`${id}-url`}>{t('jira.fields.baseUrl')}</FieldLabel>
          <Input
            id={`${id}-url`}
            type="url"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={Boolean(baseUrlError)}
            {...register('baseUrl')}
          />
          {baseUrlError && <FieldError>{baseUrlError}</FieldError>}
        </Field>
        <Field data-invalid={emailError ? true : undefined}>
          <FieldLabel htmlFor={`${id}-email`}>{t('jira.fields.email')}</FieldLabel>
          <Input
            id={`${id}-email`}
            type="email"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            aria-invalid={Boolean(emailError)}
            {...register('email')}
          />
          {emailError && <FieldError>{emailError}</FieldError>}
        </Field>
      </FieldGroup>

      {serverError && (
        <Alert variant="destructive">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" disabled={update.isPending || !isDirty}>
          {update.isPending && <Spinner data-icon="inline-start" />}
          {t('common.save')}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function EditConnectionDialog({
  connection,
  open,
  onOpenChange,
}: {
  connection: JiraConnection
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <EditConnectionForm connection={connection} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}

/**
 * Replaces the stored token. Write-only like everywhere else the token
 * appears: nothing to prefill or reveal, because the server never sends it
 * back. It lives in this input's state only, is cleared on success, and a
 * failed save leaves it in the box so a typo can be fixed without pasting
 * again. The server checks the new token against the site before it replaces
 * the old one, so a bad paste leaves the working token in place.
 */
function ReplaceTokenForm({
  connection,
  onClose,
}: {
  connection: JiraConnection
  onClose: () => void
}) {
  const { t } = useTranslation()
  const update = useUpdateJiraConnection()
  const [serverError, setServerError] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<ReplaceTokenFormValues>({
    resolver: zodResolver(replaceTokenFormSchema),
    defaultValues: { apiToken: '' },
  })

  const submit = (values: ReplaceTokenFormValues) => {
    setServerError(null)
    update.mutate(
      { path: { id: connection.id }, body: { apiToken: values.apiToken } },
      {
        onSuccess: () => {
          toast.add({ title: t('jira.connection.tokenReplaced'), type: 'success' })
          onClose()
        },
        onError: (e) => setServerError(apiErrorMessage(e, t('jira.connection.saveFailed'))),
        // The request, token included, is dropped from the mutation as soon as
        // it is done with.
        onSettled: () => update.reset(),
      },
    )
  }

  const tokenError = errors.apiToken?.message ? t(errors.apiToken.message) : undefined
  const id = `jira-token-${connection.id}`

  return (
    <form onSubmit={handleSubmit(submit)} noValidate className="flex flex-col gap-4">
      <DialogHeader>
        <DialogTitle>{t('jira.connection.tokenTitle')}</DialogTitle>
        <DialogDescription>
          {t('jira.connection.tokenLead', { name: connection.name })}
        </DialogDescription>
      </DialogHeader>

      <Field data-invalid={tokenError ? true : undefined}>
        <FieldLabel htmlFor={id}>{t('jira.fields.newApiToken')}</FieldLabel>
        <Input
          id={id}
          type="password"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="font-mono"
          aria-invalid={Boolean(tokenError)}
          {...register('apiToken')}
        />
        {tokenError && <FieldError>{tokenError}</FieldError>}
        <FieldDescription>{t('jira.fields.apiTokenHint')}</FieldDescription>
      </Field>

      {serverError && (
        <Alert variant="destructive">
          <AlertDescription>{serverError}</AlertDescription>
        </Alert>
      )}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button type="submit" disabled={update.isPending}>
          {update.isPending && <Spinner data-icon="inline-start" />}
          {t('jira.connection.tokenSave')}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function ReplaceTokenDialog({
  connection,
  open,
  onOpenChange,
}: {
  connection: JiraConnection
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <ReplaceTokenForm connection={connection} onClose={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  )
}
