import { zodResolver } from '@hookform/resolvers/zod'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { Trans, useTranslation } from 'react-i18next'
import { apiErrorMessage } from '@/features/projects/lib/api-error'
import { toast } from '@/shared/components'
import { Alert, AlertDescription } from '@/shared/ui/alert'
import { Button } from '@/shared/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/shared/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/shared/ui/field'
import { Input } from '@/shared/ui/input'
import { Spinner } from '@/shared/ui/spinner'
import { useCreateJiraConnection } from '../hooks/use-jira'
import {
  type CreateConnectionFormValues,
  createConnectionFormSchema,
} from '../model/connection-form.schema'
import { API_TOKENS_URL, JiraExternalLink } from './jira-external-link'

const FIELD_ID = 'jira-connection'

/**
 * Adds a Jira connection: the site, the account's email and an API token.
 *
 * The token is write-only, the way the Telegram bot token is
 * (`features/telegram/components/bot-token-card.tsx`): the server never sends
 * it back, so it lives only in this input — masked, never autofilled — and is
 * cleared the moment the save succeeds. A failed save leaves everything,
 * token included, in the form so a typo in any field can be fixed without
 * retyping the rest. The server checks the token against the site before it
 * stores anything, so "refused by Jira" (400) and "could not reach the site"
 * (503) come back as the save's own error, shown as the server words them.
 */
export function AddConnectionCard() {
  const { t } = useTranslation()
  const create = useCreateJiraConnection()
  const [serverError, setServerError] = useState<string | null>(null)

  const {
    register,
    handleSubmit,
    reset,
    formState: { errors },
  } = useForm<CreateConnectionFormValues>({
    resolver: zodResolver(createConnectionFormSchema),
    defaultValues: { name: '', baseUrl: '', email: '', apiToken: '' },
  })

  const submit = (values: CreateConnectionFormValues) => {
    setServerError(null)
    create.mutate(
      {
        body: {
          // Blank means "name it after the site", which is the server's to do.
          ...(values.name ? { name: values.name } : {}),
          baseUrl: values.baseUrl,
          email: values.email,
          apiToken: values.apiToken,
        },
      },
      {
        onSuccess: (connection) => {
          reset()
          toast.add({
            title: connection.accountName
              ? t('jira.add.connectedAs', { name: connection.accountName })
              : t('jira.add.added'),
            type: 'success',
          })
        },
        onError: (e) => setServerError(apiErrorMessage(e, t('jira.add.failed'))),
        // The request, token included, is dropped from the mutation as soon as
        // it is done with.
        onSettled: () => create.reset(),
      },
    )
  }

  const fieldError = (message?: string) => (message ? t(message) : undefined)
  const baseUrlError = fieldError(errors.baseUrl?.message)
  const emailError = fieldError(errors.email?.message)
  const tokenError = fieldError(errors.apiToken?.message)
  const nameError = fieldError(errors.name?.message)

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('jira.add.heading')}</CardTitle>
        <CardDescription>
          <Trans
            i18nKey="jira.add.lead"
            components={{ tokens: <JiraExternalLink href={API_TOKENS_URL} /> }}
          />
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit(submit)} noValidate className="flex flex-col gap-4">
          <FieldGroup>
            <Field data-invalid={baseUrlError ? true : undefined}>
              <FieldLabel htmlFor={`${FIELD_ID}-url`}>{t('jira.fields.baseUrl')}</FieldLabel>
              <Input
                id={`${FIELD_ID}-url`}
                type="url"
                inputMode="url"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder="https://acme.atlassian.net"
                aria-invalid={Boolean(baseUrlError)}
                {...register('baseUrl')}
              />
              {baseUrlError && <FieldError>{baseUrlError}</FieldError>}
              <FieldDescription>{t('jira.fields.baseUrlHint')}</FieldDescription>
            </Field>

            <Field data-invalid={emailError ? true : undefined}>
              <FieldLabel htmlFor={`${FIELD_ID}-email`}>{t('jira.fields.email')}</FieldLabel>
              <Input
                id={`${FIELD_ID}-email`}
                type="email"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                aria-invalid={Boolean(emailError)}
                {...register('email')}
              />
              {emailError && <FieldError>{emailError}</FieldError>}
              <FieldDescription>{t('jira.fields.emailHint')}</FieldDescription>
            </Field>

            <Field data-invalid={tokenError ? true : undefined}>
              <FieldLabel htmlFor={`${FIELD_ID}-token`}>{t('jira.fields.apiToken')}</FieldLabel>
              {/* A password field so the token is masked on a shared screen, and
                  `autoComplete="off"` so a password manager does not offer to
                  file it away (or fill in a real password). */}
              <Input
                id={`${FIELD_ID}-token`}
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

            <Field data-invalid={nameError ? true : undefined}>
              <FieldLabel htmlFor={`${FIELD_ID}-name`}>{t('jira.fields.nameOptional')}</FieldLabel>
              <Input
                id={`${FIELD_ID}-name`}
                autoComplete="off"
                aria-invalid={Boolean(nameError)}
                {...register('name')}
              />
              {nameError && <FieldError>{nameError}</FieldError>}
              <FieldDescription>{t('jira.fields.nameHint')}</FieldDescription>
            </Field>
          </FieldGroup>

          {serverError && (
            <Alert variant="destructive">
              <AlertDescription>{serverError}</AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={create.isPending}>
              {create.isPending && <Spinner data-icon="inline-start" />}
              {create.isPending ? t('jira.add.checking') : t('jira.add.submit')}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  )
}
